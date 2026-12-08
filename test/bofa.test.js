import nock from 'nock';
import { BofAScraper } from '../lib/scrapers/BofAScraper.js';
import { fetchDescription } from '../lib/descriptions.js';

const HOST = 'https://careers.example.com';
const employer = {
  id: 'bofa', name: 'Bank of America', careers_url: `${HOST}/en-us/job-search/india`, ats_type: 'bofa',
  bofa: { host: 'careers.example.com', country: 'India' }, crawl_delay_seconds: 0.01,
};
const job = (id, extra = {}) => ({
  jobRequisitionId: String(id), postingTitle: `Role ${id}`, location: 'Hyderabad, India', city: 'Hyderabad', country: 'India',
  jcrURL: `/en-us/job-detail/${id}/role-${id}-hyderabad-india`, postedDate: '12/07/2026', lob: 'Global Technology', ...extra,
});
const q = (start) => ({ search: 'jobsByLocation', searchstring: 'India', country: 'India', start, rows: start + 200 });

afterEach(() => nock.cleanAll());

describe('BofAScraper', () => {
  test('pages with start and an end index in rows, and maps each job', async () => {
    nock(HOST).get('/robots.txt').reply(200, 'User-agent: *\nAllow: /\n');
    nock(HOST).get('/services/jobssearchservlet').query(q(0))
      .reply(200, { totalMatches: 201, jobsList: Array.from({ length: 200 }, (_, i) => job(i)) });
    nock(HOST).get('/services/jobssearchservlet').query(q(200))
      .reply(200, { totalMatches: 201, jobsList: [job(199), job(500, { location: '', city: 'Mumbai', lob: '' , family: 'Technology', postedDate: 'x' })] });
    const s = new BofAScraper(employer);
    const roles = await s.scrape();
    expect(roles).toHaveLength(201);
    expect(roles[0]).toEqual({
      externalJobId: '0', title: 'Role 0', description: '', location: 'Hyderabad, India',
      url: `${HOST}/en-us/job-detail/0/role-0-hyderabad-india`, postedDate: '2026-12-07', jobType: null, department: 'Global Technology',
    });
    expect(roles[200]).toMatchObject({ externalJobId: '500', location: 'Mumbai, India', department: 'Technology', postedDate: null });
    expect(s.presence).toEqual({ type: 'ids', complete: true });
  });

  test('a total over 1000 keeps absent roles active', async () => {
    nock(HOST).get('/robots.txt').reply(200, '');
    nock(HOST).get('/services/jobssearchservlet').query(q(0)).reply(200, { totalMatches: 1500, jobsList: [job(1)] });
    const s = new BofAScraper(employer);
    await s.scrape();
    expect(s.presence.complete).toBe(false);
  });

  test('an unexpected response is an error, not 0 roles', async () => {
    nock(HOST).get('/robots.txt').reply(200, '');
    nock(HOST).get('/services/jobssearchservlet').query(q(0)).reply(200, '<html>challenge</html>');
    await expect(new BofAScraper(employer).scrape()).rejects.toThrow('unexpected');
  });
});

describe('fetchDescription (bofa)', () => {
  const role = { job_url: `${HOST}/en-us/job-detail/7/role-7`, external_job_id: '7' };
  test('reads the JobPosting JSON-LD on the job page', async () => {
    nock(HOST).get('/robots.txt').reply(200, 'User-agent: *\nAllow: /\n');
    nock(HOST).get('/en-us/job-detail/7/role-7').reply(200, `<html><script type="application/ld+json">{"@type":"WebPage"}</script>
      <script type="application/ld+json">{"@type":"JobPosting","description":"<p>Lead the platform.</p>"}</script></html>`);
    const r = await fetchDescription(role, employer);
    expect(r.status).toBe('ok');
    expect(r.text).toContain('Lead the platform.');
  });
  test('404 is gone; another host is refused', async () => {
    nock(HOST).get('/en-us/job-detail/7/role-7').reply(404, '');
    expect((await fetchDescription(role, employer)).status).toBe('gone');
    const other = await fetchDescription({ job_url: 'https://evil.example.org/en-us/job-detail/1/x' }, employer);
    expect(other.status).toBe('error');
  });
});
