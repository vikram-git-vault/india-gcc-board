import nock from 'nock';
import { AdpScraper, adpTitle } from '../lib/scrapers/AdpScraper.js';

const SITE_HOST = 'https://myjobs.adp.com';
const API_HOST = 'https://my.adp.com';
const API_PATH = '/myadp_prefix/mycareer/public/staffing/v1/job-requisitions/apply-custom-filters';
const employer = {
  id: 'access', name: 'Access', careers_url: `${SITE_HOST}/examplecareers/cx/job-listing`, ats_type: 'adp',
  adp: { site: 'examplecareers' }, crawl_delay_seconds: 0.01,
};
const place = (code, city, name) => ({ address: { country: { codeValue: code, longName: name }, cityName: city } });
const job = (id, code = 'IND', extra = {}) => ({
  reqId: String(id), jobTitle: `Internal ${id}`, publishedJobTitle: `Role ${id}`, postingDate: '2026-12-15T00:00:00Z',
  workLevelCode: 'Full-time', jobDescription: '<p>Lead the <b>data platform</b>.</p>', jobQualifications: '<ul><li>AWS</li></ul>',
  requisitionLocations: [code === 'IND' ? place('IND', 'Chennai', 'India') : place(code, 'Ottawa', 'Canada')], ...extra,
});
const site = () => nock(SITE_HOST).get('/public/staffing/v1/career-site/examplecareers').reply(200, { name: 'Example', myJobsToken: 'tok' });
const page = (skip) => ({
  $orderby: 'postingDate desc', $top: 50, $skip: skip,
  $select: 'reqId,jobTitle,publishedJobTitle,jobDescription,jobQualifications,workLevelCode,postingDate,requisitionLocations',
});

afterEach(() => nock.cleanAll());

describe('AdpScraper', () => {
  test('reads the token, pages the list with the token headers, and keeps the India jobs', async () => {
    nock(SITE_HOST).get('/robots.txt').reply(200, '<!DOCTYPE html><html></html>');
    site();
    const all = Array.from({ length: 100 }, (_, i) => job(i, i % 2 ? 'CAN' : 'IND'));
    nock(API_HOST, { reqheaders: { myjobstoken: 'tok', rolecode: 'manager' } })
      .get(API_PATH).query(page(0)).reply(200, { count: 102, jobRequisitions: all.slice(0, 50) });
    // A dropped connection: the page is tried again.
    nock(API_HOST).get(API_PATH).query(page(50)).replyWithError({ code: 'ECONNRESET', message: 'stream has been aborted' });
    nock(API_HOST).get(API_PATH).query(page(50)).reply(200, { count: 102, jobRequisitions: all.slice(50) });
    nock(API_HOST).get(API_PATH).query(page(100))
      .reply(200, { count: 102, jobRequisitions: [job(0), job(500, 'IND', { publishedJobTitle: '', postingDate: 'x', jobQualifications: null })] });
    const s = new AdpScraper(employer);
    const roles = await s.scrape();
    expect(roles).toHaveLength(51);
    expect(roles[0]).toEqual({
      externalJobId: '0', title: 'Role 0', description: 'Lead the data platform.\n\n- AWS', location: 'Chennai, India',
      url: `${SITE_HOST}/examplecareers/cx/job-details?reqId=0`, postedDate: '2026-12-15', jobType: 'Full-time', department: null,
    });
    expect(roles[50]).toMatchObject({ externalJobId: '500', title: 'Internal 500', postedDate: null, description: 'Lead the data platform.' });
    expect(s.presence).toEqual({ type: 'ids', complete: true });
  });

  test('no token or an unexpected list is an error, not 0 roles', async () => {
    nock(SITE_HOST).get('/robots.txt').reply(404, '');
    nock(SITE_HOST).get('/public/staffing/v1/career-site/examplecareers').reply(200, '<html>login</html>');
    await expect(new AdpScraper(employer).scrape()).rejects.toThrow('no myJobsToken');
    nock(SITE_HOST).get('/robots.txt').reply(404, '');
    site();
    nock(API_HOST).get(API_PATH).query(page(0)).reply(200, { message: 'postingChannelId not found' });
    await expect(new AdpScraper(employer).scrape()).rejects.toThrow('unexpected ADP job-requisitions');
    // An HTTP error is not tried again; 3 dropped connections are an error.
    nock(SITE_HOST).get('/robots.txt').reply(404, '');
    site();
    nock(API_HOST).get(API_PATH).query(page(0)).reply(400, { message: 'Missing orgoid header' });
    await expect(new AdpScraper(employer).scrape()).rejects.toThrow('400');
    nock(SITE_HOST).get('/robots.txt').reply(404, '');
    site();
    nock(API_HOST).get(API_PATH).query(page(0)).times(3).replyWithError({ code: 'ECONNRESET', message: 'stream has been aborted' });
    await expect(new AdpScraper(employer).scrape()).rejects.toThrow('stream has been aborted');
    expect(nock.isDone()).toBe(true);
  });

  test('a missing site is a config error', () => {
    expect(() => new AdpScraper({ ...employer, adp: {} })).toThrow('config.adp.site');
  });

  test('adpTitle finds the title in the job text when the name is internal, with a code', () => {
    const t = (jobTitle, text, publishedJobTitle) => adpTitle({ jobTitle, publishedJobTitle }, text);
    expect(t('Internal', 'anything', ' Director, Data ')).toBe('Director, Data');
    // A real title (no code) stays, also when the text has another title.
    expect(t('Director-Enterprise Data Platform', 'Senior Product Manager\nMore')).toBe('Director-Enterprise Data Platform');
    // publishedJobTitle is a copy of the internal name.
    expect(t('SCS N8 Product Management 172933', 'Senior Product Manager\nWHAT YOULL DO:', 'SCS N8 Product Management 172933')).toBe('Senior Product Manager');
    expect(t('SCS N8 Product Management 172933', 'Senior Product Manager\nWHAT YOULL DO:')).toBe('Senior Product Manager');
    expect(t('Dir Communications-G20588', 'ADP Retirement Services is hiring a Director, Participant Communications.\nMore')).toBe('Director, Participant Communications');
    expect(t('Payroll IRISE-1S597K', 'ob Description \u2013 Client Services Associate (Client Facing)\nRole')).toBe('Client Services Associate (Client Facing)');
    expect(t('ESI RPA Core Team 168197', 'Seeking a Senior .NET Developer with strong experience in Angular.')).toBe('Senior .NET Developer');
    expect(t('SCS Integrations 171333', 'Job Summary\n\nWe are seeking a skilled PeopleSoft Developer with expertise in HRMS.')).toBe('PeopleSoft Developer');
    // Not a title: a heading, a line of dots, a long sentence. Then jobTitle
    // without its team number.
    expect(t('India Transformation Office 172795', 'Key Responsibilities:\n- Operational Strategy')).toBe('India Transformation Office');
    expect(t('DataCloud Analytics Commercialize 172818', 'Data engineers, ..........')).toBe('DataCloud Analytics Commercialize');
    expect(t('WFS Prod Dev 171042', 'Participate in designing, building and integrating new and existing application components with your team')).toBe('WFS Prod Dev');
    expect(t('Database 171458', '')).toBe('Database');
    expect(t('Assoc Payroll Specialist-G21775', 'Excellent communication skills')).toBe('Assoc Payroll Specialist');
  });
});
