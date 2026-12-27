import { normalizeMerchant } from "../categorize/normalize.ts";

/**
 * What a charge's name says about the service behind it. Only names go in
 * here: which services do the same job is common knowledge, and what a person
 * uses is not in the charges.
 */

/** Companies that bill for many different things under one name, so two charges say nothing about one service. */
const STOREFRONTS = /^(APPLE|APPLE COM|APPLE COM BILL|APPLE SERVICES|GOOGLE|GOOGLE PLAY|GOOGLE SERVICES|AMAZON|AMAZON DIGITAL|AMAZON PRIME VIDEO|PRIME VIDEO|PRIME VIDEO CHANNELS|MICROSOFT|MICROSOFT STORE|PAYPAL|ROKU|STEAM|STEAM GAMES|PATREON|SUBSTACK|TWITCH)$/;

export const isStorefront = (label: string): boolean => STOREFRONTS.test(normalizeMerchant(label, label).key);

export interface ServiceKind {
  id: string;
  /** Fits "Both cover ...". */
  noun: string;
  names: RegExp;
  /** A word like "storage" only means this in these categories. */
  categories: RegExp;
}

/**
 * Jobs one service usually does alone. Video isn't here: each service has its
 * own shows, so having two is not having the same thing twice.
 */
export const SERVICE_KINDS: readonly ServiceKind[] = [
  { id: "music", noun: "music", names: /\b(SPOTIFY|TIDAL|DEEZER|QOBUZ|PANDORA|YOUTUBE ?PREMIUM|YOUTUBE ?MUSIC|MUSIC)\b/, categories: /^entertainment\.(streaming|media)$/ },
  { id: "storage", noun: "cloud storage", names: /\b(DROPBOX|GOOGLE ?ONE|ICLOUD|ONEDRIVE|PCLOUD|STORAGE)\b/, categories: /^software\./ },
  { id: "vpn", noun: "a VPN", names: /VPN\b|\bSURFSHARK\b/, categories: /^software\./ },
  { id: "passwords", noun: "a password manager", names: /\b(1PASSWORD|LASTPASS|DASHLANE|BITWARDEN)\b/, categories: /^software\./ },
  { id: "audiobooks", noun: "audiobooks", names: /\b(AUDIBLE|LIBRO ?FM|AUDIOBOOKS?)\b/, categories: /^entertainment\./ },
  { id: "assistant", noun: "an AI assistant", names: /\b(CHATGPT|OPENAI|CLAUDE|ANTHROPIC|PERPLEXITY)\b/, categories: /^software\./ },
];

/** The job a subscription does, from its name and what the bank printed. Null when the names don't say. */
export function serviceKind(label: string, description: string, category: string | null): ServiceKind | null {
  const text = `${label} ${description}`.toUpperCase().replace(/[^A-Z0-9]+/g, " ");
  return SERVICE_KINDS.find((k) => k.categories.test(category ?? "") && k.names.test(text)) ?? null;
}
