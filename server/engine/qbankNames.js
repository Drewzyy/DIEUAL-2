// Labels that mean an AAMC QPack / question bank. web/app.js (TAB_TASKS) keeps a browser copy of the CARS part.
// "CARS Question Bank" with no publisher counts as AAMC's; another publisher's name before it does not.
const OTHER = String.raw`(?:uworld|\buw\b|blueprint|jack\s*westin|\bjw\b|kaplan|khan|princeton)`;
const BANK = String.raw`(?:question\s*bank|q-?bank|qb)\b`;
const AAMC_BANK = String.raw`\baamc\b(?:(?!${OTHER})[^,;])*?\b${BANK}`;
const CARS_BANK = String.raw`(?<!${OTHER}[^,;]*)\bcars\s*${BANK}`;

export const AAMC_QBANK_RE = new RegExp(`${AAMC_BANK}|${CARS_BANK}`, 'i');
