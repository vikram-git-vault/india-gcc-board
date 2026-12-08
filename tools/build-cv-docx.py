#!/usr/bin/env python3
"""Builds a Word CV from a career-ops CV payload (JSON).

Usage: build-cv-docx.py <payload.json> <out.docx> <template.docx> [cv.md] [--location CITY]

tailor.js runs it. The template (Resume/templates/resume.docx, gitignored)
must have these paragraphs: the name first and the headline second, a
contact line with "@" and "|", the section headings "Professional Summary",
"Domain Expertise", "Accomplishments", "Area of Expertise" and "Recognition"
(the CV shows the last two as "Skills" and "Awards and Recognition"),
a "Scope:" line, and Heading4 paragraphs with a tab before the dates.

The template is one of the owner's own Word resumes. Its styles, numbering,
page setup, header and footer stay as they are. Only the body is rebuilt, by
cloning the template's own paragraphs for each part of the CV.
"""
import json, math, os, re, sys, zipfile
from xml.sax.saxutils import escape

# tailor.js runs this with python3 -I, which does not add this folder to
# the import path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cv_cuts import load_protected, trim  # noqa: E402

args = sys.argv[1:]
# --location: the city of the role, for the contact line (owner, 2026-11-05:
# a Pune role shows Pune). Without it, the template's own location stays.
location = None
if '--location' in args:
    i = args.index('--location')
    location = args[i + 1].strip() or None
    del args[i:i + 2]
payload_path, out_path, template_path = args[0:3]
cv_path = args[3] if len(args) > 3 else None
p = json.load(open(payload_path, encoding='utf-8'))

MAX_LINES = 160  # 3 pages, with a small margin (see est_lines)


def cv_section(md, name):
    m = re.search(rf'^## {re.escape(name)}\s*\n(.*?)(?=^## |\Z)', md, re.S | re.M)
    return [l[2:].strip() for l in (m.group(1) if m else '').splitlines() if l.startswith('- ')]


# Sections the worker may leave out are taken verbatim from cv.md. The
# accomplishments are ranked by word overlap with the tailored summary and
# competencies, so the most relevant come first.
if cv_path:
    md = open(cv_path, encoding='utf-8').read()
    if not p.get('domain_expertise'):
        items = cv_section(md, 'Domain Expertise')
        half = (len(items) + 1) // 2
        p['domain_expertise'] = [' • '.join(x) for x in (items[:half], items[half:]) if x]
    if not p.get('accomplishments'):
        focus = set(re.findall(r'[a-z0-9]{4,}', (p.get('summary', '') + ' ' + ' '.join(p.get('competencies') or [])).lower()))
        accs = []
        for line in cv_section(md, 'Accomplishments'):
            m = re.match(r'\*\*(.+?)\*\*\s*(.*)', line)
            if m:
                accs.append({'lead': m.group(1).rstrip('.'), 'text': m.group(2)})
        accs.sort(key=lambda a: -len(focus & set(re.findall(r'[a-z0-9]{4,}', (a['lead'] + ' ' + a['text']).lower()))))
        p['accomplishments'] = accs[:6]

# Owner's date style: "Aug 2022 to Jun 2026".
for e in p.get('experience') or []:
    e['dates'] = re.sub(r'\s*[-–—]\s*', ' to ', e.get('dates', ''))

with zipfile.ZipFile(template_path) as z:
    parts = {n: z.read(n) for n in z.namelist()}
doc = parts['word/document.xml'].decode('utf-8')
head, rest = doc.split('<w:body>', 1)
body, tail = rest.rsplit('</w:body>', 1)
sect = re.findall(r'<w:sectPr\b.*?</w:sectPr>', body, re.S)[-1]
paras = re.findall(r'<w:p\b[^>]*>.*?</w:p>', body, re.S)


def text(px):
    return ''.join(re.findall(r'<w:t(?:\s[^>]*)?>([^<]*)</w:t>', px))


def find(pred, what):
    for px in paras:
        if pred(text(px).strip()):
            return px
    sys.exit(f'template has no {what} paragraph')


def after(px):
    return paras[paras.index(px) + 1]


def ppr(px):
    m = re.search(r'<w:pPr>.*?</w:pPr>', px, re.S)
    return m.group(0) if m else ''


def rprs(px):
    out = []
    for r in re.findall(r'<w:r\b[^>]*>.*?</w:r>', px, re.S):
        if '<w:t' in r:
            m = re.search(r'<w:rPr>.*?</w:rPr>', r, re.S)
            out.append(m.group(0) if m else '')
    return out


def rpr(px, i=0):
    rs = rprs(px)
    return rs[min(i, len(rs) - 1)] if rs else ''


def bold(r):
    if '<w:b/>' in r:
        return r
    return r.replace('<w:rPr>', '<w:rPr><w:b/><w:bCs/>', 1) if r else '<w:rPr><w:b/><w:bCs/></w:rPr>'


def nodash(t):
    """Owner's rule: no em or en dashes. A range becomes "to", a joined pair
    gets a hyphen, an aside gets a comma. The worker must rephrase them; this
    is the last safety net."""
    t = re.sub(r'(\d)\s*[–—]\s*(\d)', r'\1 to \2', t)
    t = re.sub(r'(\w)[–—](\w)', r'\1-\2', t)
    t = re.sub(r'\s*[–—]\s*$', '', t)
    return re.sub(r'\s*[–—]\s*', ', ', t)


def run(t, r='', tab=False):
    return f'<w:r>{r}{"<w:tab/>" if tab else ""}<w:t xml:space="preserve">{escape(nodash(t))}</w:t></w:r>'


SMALL = {'and', 'or', 'of', 'for', 'the', 'to', 'in', 'on', 'with', 'vs'}


def label(cat):
    """Owner's skill label style: "Cloud and Architecture:"."""
    words = cat.strip().rstrip(':').split()
    return ' '.join(w if i and w.lower() in SMALL else w[:1].upper() + w[1:] for i, w in enumerate(words)) + ':'


def runs_md(t, r):
    """Text with **bold** spans as runs."""
    return ''.join(run(seg, bold(r) if i % 2 else r)
                   for i, seg in enumerate(re.split(r'\*\*', t)) if seg)


def para(proto, inner, spacing=None):
    pp = ppr(proto)
    if spacing:
        pp = with_spacing(pp, *spacing)
    return f'<w:p>{pp}{inner}</w:p>'


# Owner's rule (2026-11-05): from Domain Expertise on, each bullet line has
# 2 pt before and 2 pt after (40 twentieths of a point), the same for all.
BULLET_SPACING = (40, 40)


def with_spacing(pp, before, after):
    """The paragraph properties with this space before and after. Other
    spacing attributes (line) stay; automatic spacing is turned off."""
    if not pp:
        return f'<w:pPr><w:spacing w:before="{before}" w:after="{after}"/></w:pPr>'
    m = re.search(r'<w:spacing\b[^>]*/>', pp)
    if m:
        attrs = re.sub(r'\s+w:(?:before|after|beforeAutospacing|afterAutospacing|beforeLines|afterLines)="[^"]*"', '', m.group(0)[len('<w:spacing'):-2])
        return pp.replace(m.group(0), f'<w:spacing w:before="{before}" w:after="{after}"{attrs}/>', 1)
    # Schema order: w:spacing comes before w:ind, w:jc and w:rPr.
    tag = f'<w:spacing w:before="{before}" w:after="{after}"/>'
    m = re.search(r'<w:(?:ind|contextualSpacing|mirrorIndents|suppressOverlap|jc|textDirection|textAlignment|textboxTightWrap|outlineLvl|divId|cnfStyle|rPr|sectPr|pPrChange)\b|</w:pPr>', pp)
    return pp[:m.start()] + tag + pp[m.start():]


def contact_line(px):
    """The template's contact line, with the role's city as the location
    (the text of its first run, before the first "|")."""
    if not location:
        return px
    return re.sub(r'(<w:t(?:\s[^>]*)?>)[^<]*(</w:t>)', lambda m: m.group(1) + escape(location) + m.group(2), px, count=1)


# Prototype paragraphs from the template.
P_NAME = paras[0]
P_HEAD = paras[1]
P_CONTACT = find(lambda t: '@' in t and '|' in t, 'contact')
P_SECTION = find(lambda t: t == 'Accomplishments', 'section heading')
P_ACC = after(P_SECTION)
P_SUMMARY = after(find(lambda t: t == 'Professional Summary', 'summary heading'))
P_DOMAIN = after(find(lambda t: t == 'Domain Expertise', 'domain heading'))
# A heading with a right tab before the dates: the first is a role, the
# last is an education entry.
TAB_HEADS = [x for x in paras if 'Heading4' in x and '<w:tab/>' in x]
if not TAB_HEADS:
    sys.exit('template has no role heading (Heading4 with a tab)')
P_ROLE = TAB_HEADS[0]
P_SCOPE = find(lambda t: t.startswith('Scope:'), 'scope line')
P_BULLET = after(P_SCOPE)
P_SKILL = after(find(lambda t: t == 'Area of Expertise', 'skills heading'))
# From the Recognition heading to the end of the body (Recognition and
# Education), exactly as the template has it. The payload's awards,
# education and certifications are not used.
_recog = body.index(find(lambda t: t == 'Recognition', 'recognition heading'))
TAIL = re.findall(r'<w:p\b[^>]*/>|<w:p\b[^>]*>.*?</w:p>|<w:tbl\b.*?</w:tbl>', body[_recog:body.rindex('<w:sectPr')], re.S)

# Workday parsing (owner, 2026-12-03, the same fix as the Resume _kit
# build.py). Workday merged roles and read the wrong company when a role
# heading was "Title, Company <tab> Dates". Now:
#   line 1: job title <tab> dates (the template's role heading)
#   line 2: Company | Location (italic, its own paragraph)
# "(client: ...)" goes out of the title, because Workday read it as the
# company. Section titles use names that parsers know: "Area of Expertise"
# is "Skills", "Recognition" is "Awards and Recognition".
SKILLS_TITLE = 'Skills'
AWARDS_TITLE = 'Awards and Recognition'
TAIL = [x.replace('>Recognition<', f'>{AWARDS_TITLE}<', 1) if text(x).strip() == 'Recognition' else x for x in TAIL]


def role_location():
    """The location on each role's company line: cv_role_location in
    config/private/owner.json, else "<home_city>, India", else none."""
    folder = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'config', 'private')
    for name in ('owner.json', 'owner_example.json'):
        f = os.path.join(folder, name)
        if os.path.exists(f):
            o = json.load(open(f, encoding='utf-8'))
            if o.get('cv_role_location'):
                return o['cv_role_location']
            return f"{o['home_city']}, India" if o.get('home_city') else ''
    return ''


ROLE_LOC = role_location()


def keep_next(pp):
    """Paragraph properties with "keep with next", so the role heading stays
    on the same page as its company line."""
    if '<w:keepNext/>' in pp:
        return pp
    if not pp:
        return '<w:pPr><w:keepNext/></w:pPr>'
    m = re.search(r'<w:pStyle\b[^>]*/>', pp)
    i = m.end() if m else len('<w:pPr>')
    return pp[:i] + '<w:keepNext/>' + pp[i:]


def company_line(company):
    """Line 2 of a role: "Company | Location", italic, the role heading's font."""
    t = ' | '.join(x for x in (company, ROLE_LOC) if x)
    m = re.search(r'<w:rFonts\b[^>]*/>', rpr(P_ROLE, 0))
    r = f'<w:rPr>{m.group(0) if m else ""}<w:i/><w:iCs/><w:color w:val="auto"/></w:rPr>'
    return (f'<w:p><w:pPr><w:keepNext/><w:spacing w:before="0" w:after="40"/></w:pPr>'
            f'{run(t, r)}</w:p>')


def headline(p):
    """Line under the name: the role title, then the JD's top keywords."""
    if p.get('headline'):
        return p['headline']
    title = (p.get('candidate') or {}).get('title') or ''
    seen = set(re.findall(r'[a-z]{4,}', title.lower()))
    out = [title] if title else []
    for c in p.get('competencies') or []:
        words = set(re.findall(r'[a-z]{4,}', c.lower()))
        if words and not words <= seen and len(' | '.join(out + [c])) <= 135:
            out.append(c)
            seen |= words
    return ' | '.join(out)


def build(p):
    out = [P_NAME]

    def section(name):
        out.append(para(P_SECTION, run(name, rpr(P_SECTION))))

    title = headline(p)
    if title:
        out.append(para(P_HEAD, run(title.upper(), rpr(P_HEAD))))
    out.append(contact_line(P_CONTACT))

    if p.get('summary'):
        section('Professional Summary')
        out.append(para(P_SUMMARY, runs_md(p['summary'], rpr(P_SUMMARY))))

    if p.get('domain_expertise'):
        section('Domain Expertise')
        for line in p['domain_expertise']:
            out.append(para(P_DOMAIN, runs_md(line, rpr(P_DOMAIN)), BULLET_SPACING))

    if p.get('accomplishments'):
        section('Accomplishments')
        for a in p['accomplishments']:
            lead = a.get('lead', '')
            # Owner's style: "**Lead.** text", the period inside the bold.
            inner = run(lead.rstrip('. ') + '.', bold(rpr(P_ACC, 0))) + run(' ', rpr(P_ACC, 1)) if lead else ''
            out.append(para(P_ACC, inner + runs_md(a.get('text', ''), rpr(P_ACC, 1)), BULLET_SPACING))

    if p.get('experience'):
        section('Professional Experience')
        for e in p['experience']:
            role = re.sub(r'\s*\(client:[^)]*\)', '', e.get('role') or '').strip()
            out.append(f'<w:p>{keep_next(ppr(P_ROLE))}' + run(role, rpr(P_ROLE, 0))
                       + run(' ' + e.get('dates', ''), rpr(P_ROLE, 1), tab=True) + '</w:p>')
            if e.get('company') or ROLE_LOC:
                out.append(company_line(e.get('company') or ''))
            if e.get('context'):
                out.append(para(P_SCOPE, runs_md(e['context'], rpr(P_SCOPE))))
            for b in e.get('bullets', []):
                out.append(para(P_BULLET, runs_md(b, rpr(P_BULLET)), BULLET_SPACING))

    skills = list(p.get('skills') or [])
    if p.get('competencies'):
        skills.insert(0, {'category': 'Core Competencies', 'items': p['competencies']})
    if skills:
        section(SKILLS_TITLE)
        for s in skills:
            # Owner's style: "**Label:** item • item", no bold in the items.
            items = s['items'] if isinstance(s['items'], str) else ' • '.join(s['items'])
            items = re.sub(r'\s*;\s*', ' • ', items.replace('**', '').strip().rstrip(';'))
            cat = s.get('category')
            inner = run(label(cat), bold(rpr(P_SKILL, 0))) + run(' ', rpr(P_SKILL, 1)) if cat else ''
            out.append(para(P_SKILL, inner + run(items, rpr(P_SKILL, 1)), BULLET_SPACING))

    # Recognition and Education: the template's own paragraphs, copied as
    # they are (owner's rule: same text and format as the latest resume).
    out.extend(TAIL)
    return out


def est_lines(paras_):
    """Estimated printed lines. Calibrated on the owner's own Word resumes in
    this template, whose saved page counts say 140-170 lines print as 3 pages."""
    n = 0.0
    for px in paras_:
        big = 'w:val="44"' in px or 'w:val="32"' in px
        n += max(1, math.ceil(len(text(px)) * (1.6 if big else 1) / 118)) + 0.3
    return n


def owner_keep():
    """The items that the trim keeps (owner's rules): cv_checks.keep in
    config/private/owner.json (gitignored), else the _example file."""
    folder = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'config', 'private')
    for name in ('owner.json', 'owner_example.json'):
        f = os.path.join(folder, name)
        if os.path.exists(f):
            keep = json.load(open(f, encoding='utf-8')).get('cv_checks', {}).get('keep')
            return re.compile(keep) if keep else re.compile(r'(?!)')
    return re.compile(r'(?!)')


KEEP_ACC = owner_keep()
# Older-role bullets that are never cut (config/private/cv-rules.md).
PROTECTED = load_protected(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'config', 'private'))


# Owner's rule: 5 skill groups, 6 as an exception, never more. The worker
# lists the groups most relevant first, so the last ones go.
MAX_GROUPS = 6
groups_cut = 0
while p.get('skills') and len(p['skills']) + (1 if p.get('competencies') else 0) > MAX_GROUPS:
    p['skills'].pop()
    groups_cut += 1

# The cut order is in cv_cuts.py. A CV still over 3 pages after all the
# cuts is kept as it is: the owner decides (the warning line below).
cut, over = trim(p, lambda q: est_lines(build(q)), MAX_LINES, KEEP_ACC, PROTECTED)
out = build(p)

parts['word/document.xml'] = (head + '<w:body>' + ''.join(out) + sect + '</w:body>' + tail).encode('utf-8')
with zipfile.ZipFile(out_path, 'w', zipfile.ZIP_DEFLATED) as z:
    for n, data in parts.items():
        z.writestr(n, data)
print(f'wrote {out_path}: ~{est_lines(out):.0f} lines (limit {MAX_LINES}), {cut} items cut, {groups_cut} skill groups over {MAX_GROUPS} cut, headline: {headline(p)}')
if over:
    # tailor.js reads this line and shows it on the board.
    print(f'WARNING: {over} (~{est_lines(out):.0f} lines, limit {MAX_LINES})')
