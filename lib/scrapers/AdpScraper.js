import { BaseScraper } from './BaseScraper.js';
import { htmlToText } from '../descriptions.js';

// ADP MyJobs career sites (myjobs.adp.com/<site>/cx). The page is an app;
// it reads the jobs from two public JSON services (no login):
//
// 1. GET https://myjobs.adp.com/public/staffing/v1/career-site/<site>
//    gives the site's public myJobsToken.
// 2. GET https://my.adp.com/myadp_prefix/mycareer/public/staffing/v1/
//    job-requisitions/apply-custom-filters with the headers myjobstoken and
//    rolecode, and OData $top and $skip, gives { count, jobRequisitions }.
//    Each job has the full description (jobDescription, jobQualifications)
//    and its requisitionLocations with a country code.
//
// The list has all the site's jobs in all countries: the scraper keeps the
// jobs with a location in adp.country (ISO 3166 alpha-3, default "IND").
// Found 2026-12-20 on Access (accesscorpcareers: 49 jobs, 3 in Chennai).
// Neither host has a robots.txt (myjobs.adp.com gives its app page,
// my.adp.com a login redirect).
//
// The title: Access sets a real jobTitle. On ADP's own site (apply),
// jobTitle (and publishedJobTitle, a copy of it) is often an internal name
// with a team or requisition code ("SCS N8 Product Management 172933",
// "Dir Communications-G20588"); the real title is in the job text ("Senior
// Product Manager"). adpTitle() finds it there.
// 100 jobs with their full text is about 650 KB, and ADP sometimes closes
// the connection during the answer (2026-12-20): 50 per page, and a page
// is tried again after a dropped connection.
const PAGE = 50;
const PAGE_TRIES = 3;
const MAX_JOBS = 2000;
const API_HOST = 'https://my.adp.com';
// Without $select the list leaves out the description and the date.
const SELECT = 'reqId,jobTitle,publishedJobTitle,jobDescription,jobQualifications,workLevelCode,postingDate,requisitionLocations';

// A title has one of these words ("PythonDeveloper" too, thus no \b at
// the start).
const ROLE_WORD = /(manager|director|\bhead\b|vice president|\bvp\b|engineer|developer|architect|consultant|associate|specialist|analyst|administrator|scientist|designer|tester|officer|executive|advisor|recruiter|programmer|representative|(team|tech|technical) lead)s?\b/i;
const LINE_PREFIX = /^(?:.{0,40}?\b(?:is|are) hiring|j?ob description|job title|title|position|role)\b\s*[–—:-]?\s*(?:(?:an?|hybrid|remote)\s+)*/i;
const SENTENCE = /\b(?:is hiring|are hiring|[Ss]eeking|[Ll]ooking for)\s+(?:an?\s+|the\s+)?(?:(?:experienced|skilled|talented|motivated|highly|seasoned|dynamic)\s+)*([A-Z.][^,;:\n]{2,60}?)\s+(?:to|with|who|for|in)\b/;

function titleLike(text) {
  if (/\.\.|[:,]\s*$/.test(String(text || ''))) return null;
  const t = String(text || '').replace(/[.\s]+$/, '').trim();
  if (!t || t.length > 80 || t.split(/\s+/).length > 10 || !ROLE_WORD.test(t)) return null;
  return t;
}

// The code at the end of an internal name: " 172933", "-16452K",
// "-G21775", "-1S597K" (5 to 8 letters and digits, 3 digits or more).
const TEAM_CODE = /[\s-]+(?=(?:[A-Z]*\d){3})[A-Z0-9]{5,8}$/;

// publishedJobTitle when it is not a copy of jobTitle. Else, for an
// internal name with a code: the first line of the job text when it is a
// title, or the role in "ADP is hiring a ...", "seeking a ... to/with ...",
// or the name without its code. A title without a code stays as it is.
export function adpTitle(job, text) {
  const published = String(job.publishedJobTitle || '').trim();
  const internal = String(job.jobTitle || '').trim();
  if (published && published !== internal) return published;
  const name = published || internal;
  if (!TEAM_CODE.test(name)) return name;
  const first = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  // A first line that is a sentence ("Seeking a ... with ...") is not a
  // title itself.
  const inLine = first.match(SENTENCE);
  const fromLine = inLine ? titleLike(inLine[1]) : titleLike(first.replace(LINE_PREFIX, ''));
  if (fromLine) return fromLine;
  const m = String(text || '').slice(0, 800).match(SENTENCE);
  const fromSentence = m && titleLike(m[1]);
  if (fromSentence) return fromSentence;
  return name.replace(TEAM_CODE, '').trim();
}

export class AdpScraper extends BaseScraper {
  constructor(employer) {
    super(employer);
    const { adp } = employer;
    if (!adp || !adp.site) {
      throw new Error(`Employer "${employer.id}" is missing config.adp.site`);
    }
    this.site = adp.site;
    this.country = adp.country || 'IND';
    this.siteUrl = `https://myjobs.adp.com/public/staffing/v1/career-site/${encodeURIComponent(this.site)}`;
    this.apiUrl = `${API_HOST}/myadp_prefix/mycareer/public/staffing/v1/job-requisitions/apply-custom-filters`;
  }

  async fetchListings() {
    const { data: site } = await this.client.get(this.siteUrl, { headers: { Accept: 'application/json' } });
    if (!site || typeof site !== 'object' || !site.myJobsToken) {
      throw new Error('unexpected ADP career-site response (no myJobsToken)');
    }
    const headers = {
      Accept: 'application/json', myjobstoken: site.myJobsToken, rolecode: 'manager', Origin: 'https://myjobs.adp.com',
    };
    const jobs = [];
    let total = Infinity;
    for (let skip = 0; skip < Math.min(total, MAX_JOBS); skip += PAGE) {
      const data = await this.getPage(skip, headers);
      if (!data || typeof data !== 'object' || !Array.isArray(data.jobRequisitions)) {
        throw new Error('unexpected ADP job-requisitions response');
      }
      total = Number(data.count) || 0;
      jobs.push(...data.jobRequisitions);
      if (data.jobRequisitions.length < PAGE) break;
    }
    // More jobs than the scraper reads: a role not in the list is not closed.
    if (total > MAX_JOBS) this.presence = { type: 'ids', complete: false };
    return jobs;
  }

  // A dropped connection (no HTTP status) is tried again; an HTTP error is
  // not.
  async getPage(skip, headers) {
    for (let attempt = 1; ; attempt += 1) {
      await this.delay();
      try {
        const { data } = await this.client.get(this.apiUrl, {
          params: { $orderby: 'postingDate desc', $select: SELECT, $top: PAGE, $skip: skip },
          headers,
        });
        return data;
      } catch (err) {
        if ((err.response && err.response.status) || attempt >= PAGE_TRIES) throw err;
      }
    }
  }

  extractRoles(jobs) {
    const seen = new Set();
    const out = [];
    for (const j of jobs) {
      const id = String(j.reqId || '');
      if (!id || seen.has(id)) continue;
      const place = (j.requisitionLocations || [])
        .map((l) => (l && l.address) || {})
        .find((a) => a.country && a.country.codeValue === this.country);
      if (!place) continue;
      seen.add(id);
      const description = [j.jobDescription, j.jobQualifications].map(htmlToText).filter(Boolean).join('\n\n');
      out.push({
        externalJobId: id,
        title: adpTitle(j, htmlToText(j.jobDescription)),
        description,
        location: [place.cityName, place.country.longName].filter(Boolean).join(', '),
        url: `https://myjobs.adp.com/${this.site}/cx/job-details?reqId=${encodeURIComponent(id)}`,
        postedDate: /^\d{4}-\d{2}-\d{2}/.test(String(j.postingDate || '')) ? String(j.postingDate).slice(0, 10) : null,
        jobType: (j.workLevelCode && j.workLevelCode.shortName) || (typeof j.workLevelCode === 'string' ? j.workLevelCode : null),
        department: null,
      });
    }
    return out;
  }
}
