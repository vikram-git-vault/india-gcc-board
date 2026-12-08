import { BaseScraper } from './BaseScraper.js';

// Bank of America's own careers site (careers.bankofamerica.com). Its India
// roles are not on the Workday site "lateral-us" (US roles only: there the
// text "India" matched Indianapolis and Indian Land, and the board read 0
// India roles on every run up to 2026-12-08). The site's page
// /en-us/job-search/india uses the JSON service below. robots.txt allows all.
//
// The service: GET /services/jobssearchservlet with search=jobsByLocation,
// searchstring=India and country=India (all three are necessary; the
// country alone does not filter). "start" is the first index and "rows" is
// the END index, not a page size (start=10&rows=100 gives 90 jobs). The
// service gives at most the first 1000 results of a search.
// The list has no description: lib/descriptions.js reads it from the job
// page (schema.org JobPosting JSON-LD).
const PAGE = 200;
const MAX_RESULTS = 1000;

export class BofAScraper extends BaseScraper {
  constructor(employer) {
    super(employer);
    const { bofa } = employer;
    if (!bofa || !bofa.host) {
      throw new Error(`Employer "${employer.id}" is missing config.bofa.host`);
    }
    this.host = bofa.host;
    this.country = bofa.country || 'India';
    this.apiUrl = `https://${this.host}/services/jobssearchservlet`;
  }

  async fetchListings() {
    const jobs = [];
    let total = Infinity;
    for (let start = 0; start < Math.min(total, MAX_RESULTS); start += PAGE) {
      if (start > 0) await this.delay();
      const { data } = await this.client.get(this.apiUrl, {
        params: { search: 'jobsByLocation', searchstring: this.country, country: this.country, start, rows: start + PAGE },
        headers: { Accept: 'application/json' },
      });
      if (!data || typeof data !== 'object' || !('totalMatches' in data)) {
        throw new Error('unexpected jobssearchservlet response');
      }
      total = Number(data.totalMatches) || 0;
      const batch = data.jobsList || [];
      jobs.push(...batch);
      if (batch.length < PAGE) break;
    }
    // More results than the service gives: the roles after the first 1000
    // are not read, so a role not in the list is not closed.
    if (total > MAX_RESULTS) this.presence = { type: 'ids', complete: false };
    return jobs;
  }

  extractRoles(jobs) {
    const seen = new Set();
    const out = [];
    for (const j of jobs) {
      const id = String(j.jobRequisitionId || '');
      if (!id || seen.has(id) || !j.jcrURL) continue;
      seen.add(id);
      out.push({
        externalJobId: id,
        title: j.postingTitle,
        description: '',
        location: j.location || [j.city, j.country].filter(Boolean).join(', '),
        url: new URL(j.jcrURL, `https://${this.host}`).href,
        postedDate: usDate(j.postedDate),
        jobType: j.timeType || null,
        department: j.lob || j.family || null,
      });
    }
    return out;
  }
}

// "12/07/2026" (month/day/year) -> "2026-12-07".
function usDate(s) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(s || ''));
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}
