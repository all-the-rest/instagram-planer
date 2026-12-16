import type { Repository } from "../store/repository.ts";

/**
 * Editorial helpers. The model itself is provided by OpenCode (skill + CLI),
 * not by this core: we prepare compact inputs, validate its output and cache
 * results per content hash so an unchanged image is never analysed twice.
 */

export interface ContactSheetSlot {
  position: 0 | 1 | 2 | 3;
  assetId: string;
}

export interface ContactSheet {
  index: number;
  slots: ContactSheetSlot[];
}

/** 2x2 sheets, up to four proportionally fitted images, empty slots omitted. */
export function buildContactSheets(assetIds: string[], perSheet = 4): ContactSheet[] {
  if (perSheet < 1 || perSheet > 4) throw new Error("perSheet must be 1..4");
  const unique = [...new Set(assetIds)];
  const sheets: ContactSheet[] = [];
  for (let i = 0; i < unique.length; i += perSheet) {
    const slots = unique.slice(i, i + perSheet).map((assetId, index) => ({
      position: index as ContactSheetSlot["position"],
      assetId,
    }));
    sheets.push({ index: sheets.length, slots });
  }
  return sheets;
}

export interface AnalysisRecord {
  model: string;
  promptVersion: string;
  summary: string;
  favorite: boolean;
  createdAt: string;
}

/** Analysis cache keyed by content hash: unchanged images reuse results. */
export class AnalysisCache {
  private readonly repo: Repository;

  constructor(repo: Repository) {
    this.repo = repo;
  }

  private key(contentHash: string, model: string, promptVersion: string): string {
    return `analysis.${contentHash}.${model}.${promptVersion}`;
  }

  get(contentHash: string, model: string, promptVersion: string): AnalysisRecord | null {
    return this.repo.getSetting<AnalysisRecord | null>(this.key(contentHash, model, promptVersion), null);
  }

  set(contentHash: string, record: AnalysisRecord): void {
    this.repo.setSetting(this.key(contentHash, record.model, record.promptVersion), record);
  }
}

/**
 * Default output shape: a single strong image, or a carousel of 3-5 distinct
 * favorites. Never pads a weak selection.
 */
export function defaultSelection(favorites: string[]): string[] {
  const unique = [...new Set(favorites)];
  if (unique.length <= 1) return unique;
  return unique.slice(0, 5);
}

export interface CaptionImageInput {
  assetId: string;
  altText: string;
  classification: "red" | "yellow" | "green" | "unknown";
}

export interface CaptionValidation {
  ok: boolean;
  problems: string[];
}

/**
 * Structural caption check. It cannot judge prose, but it catches the
 * dangerous classes: unconfirmed handles, missing alt text, length limits and
 * the yellow no-identifying rule.
 */
export function validateCaption(input: {
  caption: string;
  images: CaptionImageInput[];
  allowedHandles: string[];
}): CaptionValidation {
  const problems: string[] = [];
  const { caption, images, allowedHandles } = input;

  if (caption.length > 2200) problems.push(`caption is ${caption.length} characters (max 2200)`);
  for (const image of images) {
    if (!image.altText.trim()) problems.push(`missing alt text for image ${image.assetId}`);
    if (image.classification === "red") problems.push(`image ${image.assetId} is red and must not be in a draft`);
    if (image.classification === "unknown") problems.push(`image ${image.assetId} is unknown and needs clarification`);
  }

  const handles = [...caption.matchAll(/(^|[\s.,;:!?()"'])[@＠]([A-Za-z0-9._]{2,30})/gu)].map((match) => match[2] as string);
  const allowed = new Set(allowedHandles.map((handle) => handle.replace(/^@/, "").toLowerCase()));
  for (const handle of handles) {
    if (!allowed.has(handle.toLowerCase())) problems.push(`handle @${handle} is not confirmed`);
  }

  const yellow = images.some((image) => image.classification === "yellow");
  if (yellow) {
    if (handles.length > 0) problems.push("yellow post must not mention handles");
    if (/#\S+/u.test(caption)) problems.push("yellow post must not carry hashtags without private review");
  }

  return { ok: problems.length === 0, problems };
}
