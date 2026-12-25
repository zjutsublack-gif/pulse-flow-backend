import { randomUUID } from 'node:crypto';
import { workspacePool, writeWorkspace } from './workspaceStore.ts';

/**
 * Lead import from the ZeusScrape platform (gm-repo-backend).
 *
 * The scraper stores leads in its own shape (`ScrapedLead`: name, phone,
 * cleanWebsiteUrl, placeId, averageRating, ...). Pulse Flow stores a
 * different shape (`Lead`: businessName, phoneE164, websiteClean,
 * googlePlaceId, rating, ...). This module is the single translation point:
 * the scraper (or any other client) POSTs scraped leads here, and they land
 * in the caller's Pulse Flow workspace exactly as if the user had imported
 * the CSV — a new lead list plus one `leads` row per lead in PostgreSQL.
 *
 * Auth is the same Firebase ID token Pulse Flow already uses
 * (`X-Firebase-ID-Token` header, verified by the `/api` middleware in
 * createApiApp.ts), so the same account works on both platforms. The uid is
 * taken ONLY from the verified token — never from the request body — so one
 * user can never write into another user's workspace.
 */

type RawLead = Record<string, unknown>;

function str(value: unknown): string {
  return value === null || value === undefined ? '' : String(value).trim();
}

/** Mirrors the frontend CSV importer's normalizePhoneE164 exactly. */
function normalizePhoneE164(rawStandard: string, rawPhone: string): string {
  const input = rawStandard || rawPhone;
  if (!input) return '';
  const trimmed = input.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7) return '';
  if (trimmed.startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return `+${digits}`;
}

/** Digits-only key used for duplicate/previously-contacted matching. */
function normalizePhoneKey(phone: string): string {
  let d = (phone || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  return d.length >= 7 ? d : '';
}

function cleanWebsiteUrl(rawClean: string, rawWebsite: string): string {
  const val = (rawClean || rawWebsite || '').trim();
  if (!val || val.toLowerCase() === 'null' || val.toLowerCase() === 'n/a' || val === '-') return '';
  return val.slice(0, 512);
}

function toFiniteNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : parseFloat(str(value));
  return Number.isFinite(n) ? n : 0;
}

export interface ImportedPulseLead {
  businessName: string;
  googlePlaceId: string;
  keywordSource: string;
  category: string;
  businessStatus: string;
  yearsInBusiness: string;
  rating: number;
  reviewCount: number;
  reviewHighlight: string;
  serviceHighlights: string;
  phoneE164: string;
  emailPrimary: string;
  emailSecondary: string;
  websiteClean: string;
  completeAddress: string;
  city: string;
  state: string;
  country: string;
  googleMapsUrl: string;
  pipelineState: string;
  tags: string[];
  doNotContact: boolean;
  previouslyContacted: boolean;
  stickyWhatsappAccountId: string;
  stickyGmailAccountId: string;
  dealValue: number;
  notes: string;
}

/** Translate one ScrapedLead (ZeusScrape shape) into a Pulse Flow lead. */
export function mapScrapedLead(raw: RawLead, previouslyContacted: boolean): ImportedPulseLead {
  const businessStatusRaw = str(raw.businessStatus).toLowerCase();
  const businessStatus = businessStatusRaw.includes('closed')
    ? 'Closed'
    : businessStatusRaw.includes('open') || businessStatusRaw.includes('operational')
      ? 'Open'
      : 'Status Unknown';

  const rating = Math.min(5, Math.max(0, toFiniteNumber(raw.averageRating ?? raw.rating)));
  const reviewCount = Math.max(0, Math.trunc(toFiniteNumber(raw.reviewsCount ?? raw.reviewCount)));
  const phoneE164 = normalizePhoneE164(str(raw.phoneStandardFormat), str(raw.internationalPhone) || str(raw.phone) || str(raw.whatsapp));
  const emailPrimary = str(raw.email1 ?? raw.emailPrimary).toLowerCase().slice(0, 256);
  const emailSecondary = str(raw.email2 ?? raw.emailSecondary).toLowerCase().slice(0, 256);
  const websiteClean = cleanWebsiteUrl(str(raw.cleanWebsiteUrl), str(raw.website) || str(raw.domain));

  const completeAddress = (str(raw.fullAddress) || str(raw.completeAddress) || [str(raw.streetAddress), str(raw.city), str(raw.state), str(raw.zip)].filter(Boolean).join(', ')).slice(0, 512);
  const googleMapsUrl = (str(raw.gmbUrl) || str(raw.googleMapsUrl) || str(raw.reviewUrl)).slice(0, 1024);

  const tags: string[] = [];
  tags.push(websiteClean ? 'Has Website' : 'No Website');
  tags.push(emailPrimary || emailSecondary ? 'Has Email' : 'No Email');
  if (phoneE164) tags.push('Has Phone');
  if (phoneE164 && (emailPrimary || emailSecondary)) tags.push('Multi-Channel Ready');
  tags.push(businessStatus);
  if (rating >= 4.8) tags.push('Top Rated (4.8+)');
  if (reviewCount >= 100) tags.push('High Reviews (100+)');

  return {
    businessName: (str(raw.name) || str(raw.businessName) || 'Unnamed Business').slice(0, 300),
    googlePlaceId: str(raw.placeId ?? raw.googlePlaceId).slice(0, 256),
    keywordSource: (str(raw.keyword) || str(raw.searchKeyword) || str(raw.keywordSource)).slice(0, 200),
    category: (str(raw.firstCategory) || str(raw.category)).slice(0, 200),
    businessStatus,
    yearsInBusiness: '',
    rating,
    reviewCount,
    reviewHighlight: str(raw.summary).slice(0, 2000),
    serviceHighlights: str(raw.allCategories || raw.serviceOptions).slice(0, 1000),
    phoneE164,
    emailPrimary,
    emailSecondary,
    websiteClean,
    completeAddress,
    city: str(raw.city).slice(0, 128),
    state: str(raw.state).slice(0, 128),
    country: (str(raw.country) || str(raw.countryCode)).slice(0, 128),
    googleMapsUrl,
    pipelineState: 'NEW_LEAD',
    tags: tags.slice(0, 20),
    doNotContact: false,
    previouslyContacted,
    stickyWhatsappAccountId: '',
    stickyGmailAccountId: '',
    dealValue: 0,
    notes: '',
  };
}

export interface LeadImportOptions {
  listName?: string;
  fileName?: string;
  excludeClosed?: boolean;
  deduplicate?: boolean;
  excludePreviouslyContacted?: boolean;
}

export interface LeadImportResult {
  listId: string;
  listName: string;
  totalRows: number;
  imported: number;
  excludedClosed: number;
  excludedDuplicates: number;
  excludedPreviouslyContacted: number;
  noWebsiteCount: number;
  hasEmailCount: number;
  hasPhoneCount: number;
  openCount: number;
  closedCount: number;
}

const MAX_IMPORT_LEADS = 20000;

/**
 * Import scraped leads into a user's Pulse Flow workspace.
 *
 * Writes (in 500-row batches, matching the frontend importer):
 * - 1 `leadLists` row describing the import
 * - 1 `leads` row per accepted lead, with fresh ids and timestamps
 *
 * Duplicates are detected within the batch (placeId / phone / email) and
 * against leads already in the workspace (placeId exact, phone by
 * normalized key). Previously-contacted detection mirrors the CSV importer
 * (phone/email/placeId seen in any existing lead).
 */
export async function importScrapedLeads(
  uid: string,
  rawLeads: RawLead[],
  options: LeadImportOptions = {},
): Promise<LeadImportResult> {
  if (!Array.isArray(rawLeads) || rawLeads.length === 0) {
    throw new TypeError('No leads were provided');
  }
  if (rawLeads.length > MAX_IMPORT_LEADS) {
    throw new TypeError(`Too many leads in one import (max ${MAX_IMPORT_LEADS})`);
  }
  const excludeClosed = options.excludeClosed !== false;
  const deduplicate = options.deduplicate !== false;
  const excludePreviouslyContacted = options.excludePreviouslyContacted === true;

  const db = await workspacePool();

  // Existing workspace identifiers for dedupe / previously-contacted checks.
  const existing = await db.query(
    `SELECT data->>'googlePlaceId' AS place_id,
            data->>'phoneE164' AS phone,
            lower(data->>'emailPrimary') AS email1,
            lower(data->>'emailSecondary') AS email2
       FROM workspace_records
      WHERE uid = $1 AND collection = 'leads'`,
    [uid],
  );
  const existingPlaceIds = new Set<string>();
  const contactedPhones = new Set<string>();
  const contactedEmails = new Set<string>();
  const contactedPlaceIds = new Set<string>();
  for (const row of existing.rows) {
    const placeId = str(row.place_id);
    const phoneKey = normalizePhoneKey(str(row.phone));
    const email1 = str(row.email1);
    const email2 = str(row.email2);
    if (placeId) { existingPlaceIds.add(placeId); contactedPlaceIds.add(placeId.toLowerCase()); }
    if (phoneKey) contactedPhones.add(phoneKey);
    if (email1) contactedEmails.add(email1);
    if (email2) contactedEmails.add(email2);
  }

  const nowIso = new Date().toISOString();
  const stamp = { seconds: Date.now() / 1000 };
  const listId = `list_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const listName = (str(options.listName) || 'ZeusScrape import').slice(0, 200);
  const fileName = (str(options.fileName) || 'zeusscrape-import').slice(0, 300);

  const seen = new Set<string>();
  const accepted: ImportedPulseLead[] = [];
  let excludedClosed = 0;
  let excludedDuplicates = 0;
  let excludedPreviouslyContacted = 0;
  let noWebsiteCount = 0;
  let hasEmailCount = 0;
  let hasPhoneCount = 0;
  let openCount = 0;
  let closedCount = 0;

  for (const raw of rawLeads) {
    if (!raw || typeof raw !== 'object') continue;
    // Peek at identity fields first for dedupe, using the same mapping.
    const phoneE164 = normalizePhoneE164(str(raw.phoneStandardFormat), str(raw.internationalPhone) || str(raw.phone) || str(raw.whatsapp));
    const placeId = str(raw.placeId ?? raw.googlePlaceId).slice(0, 256);
    const emailPrimary = str(raw.email1 ?? raw.emailPrimary).toLowerCase().slice(0, 256);
    const emailSecondary = str(raw.email2 ?? raw.emailSecondary).toLowerCase().slice(0, 256);
    const websiteClean = cleanWebsiteUrl(str(raw.cleanWebsiteUrl), str(raw.website) || str(raw.domain));
    const statusLower = str(raw.businessStatus).toLowerCase();
    const businessStatus = statusLower.includes('closed')
      ? 'Closed'
      : statusLower.includes('open') || statusLower.includes('operational')
        ? 'Open'
        : 'Status Unknown';

    if (!websiteClean) noWebsiteCount++;
    if (emailPrimary || emailSecondary) hasEmailCount++;
    if (phoneE164) hasPhoneCount++;
    if (businessStatus === 'Open') openCount++;
    else if (businessStatus === 'Closed') closedCount++;

    if (excludeClosed && businessStatus === 'Closed') {
      excludedClosed++;
      continue;
    }

    const phoneKey = normalizePhoneKey(phoneE164);
    const dedupeTokens = [
      placeId ? `pid:${placeId}` : '',
      phoneE164 ? `ph:${phoneE164}` : '',
      emailPrimary ? `em:${emailPrimary}` : '',
    ].filter(Boolean);

    if (deduplicate) {
      const isDup = dedupeTokens.some((tok) => seen.has(tok)) ||
        (placeId !== '' && existingPlaceIds.has(placeId));
      if (isDup) {
        excludedDuplicates++;
        continue;
      }
    }
    dedupeTokens.forEach((tok) => seen.add(tok));

    const isPreviouslyContacted =
      (phoneKey !== '' && contactedPhones.has(phoneKey)) ||
      (emailPrimary !== '' && contactedEmails.has(emailPrimary)) ||
      (emailSecondary !== '' && contactedEmails.has(emailSecondary)) ||
      (placeId !== '' && contactedPlaceIds.has(placeId.toLowerCase()));

    if (excludePreviouslyContacted && isPreviouslyContacted) {
      excludedPreviouslyContacted++;
      continue;
    }

    accepted.push(mapScrapedLead(raw, Boolean(isPreviouslyContacted)));
  }

  const listRecord = {
    id: listId,
    ownerId: uid,
    name: listName,
    fileName,
    totalRows: rawLeads.length,
    eligibleCount: accepted.length,
    noWebsiteCount,
    openCount,
    closedCount,
    hasEmailCount,
    hasPhoneCount,
    excludedDuplicates,
    excludedPreviouslyContacted,
    createdAt: stamp,
    updatedAt: stamp,
  };

  await writeWorkspace(uid, [{ kind: 'set', collection: 'leadLists', id: listId, data: listRecord }]);

  for (let offset = 0; offset < accepted.length; offset += 500) {
    const batch = accepted.slice(offset, offset + 500);
    const writes = batch.map((lead) => {
      const id = `lead_${Date.now()}_${randomUUID().slice(0, 10)}`;
      return {
        kind: 'set' as const,
        collection: 'leads',
        id,
        data: { ...lead, id, ownerId: uid, listId, createdAt: stamp, updatedAt: stamp },
      };
    });
    await writeWorkspace(uid, writes);
  }

  void nowIso;
  return {
    listId,
    listName,
    totalRows: rawLeads.length,
    imported: accepted.length,
    excludedClosed,
    excludedDuplicates,
    excludedPreviouslyContacted,
    noWebsiteCount,
    hasEmailCount,
    hasPhoneCount,
    openCount,
    closedCount,
  };
}
