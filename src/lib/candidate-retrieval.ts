import { tmdbFetch, type TmdbKnownTitle } from "@/lib/metadata";
import { activeHardAvoidanceKeys } from "@/lib/recommendation-trust";
import { detectAvoidedLanguageKeys, detectRequestedLanguageKeys, LANGUAGE_METADATA } from "@/lib/language-lane";
import { countryCodeMap, isOnUserPlatforms } from "@/lib/recommendation-utils";
import type { IntentContract, RawRecommendation, RecommendRequest } from "@/lib/types";

// Retrieval-first prototype (FUN_RETRIEVAL_FIRST=1).
//
// The legacy pipeline lets the model name any title and then checks afterwards whether it exists
// and where it streams, retrying when it does not. Here the order is reversed: TMDB discover
// returns real titles already filtered by region, the viewer's services, format, language and
// genre, and the model only chooses and explains from that pool. A pick that is not in the pool
// is dropped mechanically, so a made-up or region-unavailable title cannot be served.

export type RetrievalCandidate = TmdbKnownTitle & {
  title: string;
  originalTitle?: string;
  year: string;
  overview: string;
  voteAverage: number;
  voteCount: number;
};

export type RetrievalResult = {
  candidates: RetrievalCandidate[];
  providerIds: number[];
  queries: string[];
};

export const MIN_RETRIEVAL_CANDIDATES = 6;
const MAX_PROMPT_CANDIDATES = 40;

export function retrievalFirstEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FUN_RETRIEVAL_FIRST === "1";
}

type MediaType = "movie" | "tv";

// TMDB genre ids. TV has no Horror/Romance/Thriller genres, so the closest TV genres stand in.
const PRIMARY_GENRES: Record<string, Partial<Record<MediaType, number[]>>> = {
  scare: { movie: [27], tv: [9648, 10765] },
  gore: { movie: [27] },
  cry: { movie: [18], tv: [18] },
  comedy: { movie: [35], tv: [35] },
  thriller: { movie: [53, 80, 9648], tv: [80, 9648] },
  romance: { movie: [10749], tv: [18, 35] },
  weird: { movie: [878, 14, 9648], tv: [10765] },
  comfort: { movie: [35, 10751, 16, 10402], tv: [35, 10751] },
  drama: { movie: [18], tv: [18] },
};

const AVOID_GENRES: Record<string, number[]> = {
  horror: [27],
  gore: [27],
  animation: [16],
  documentary: [99],
  romance: [10749],
};

const GENRE_NAMES: Record<number, string> = {
  28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime", 99: "Documentary",
  18: "Drama", 10751: "Family", 14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music",
  9648: "Mystery", 10749: "Romance", 878: "Sci-Fi", 10770: "TV Movie", 53: "Thriller", 10752: "War",
  37: "Western", 10759: "Action & Adventure", 10762: "Kids", 10763: "News", 10764: "Reality",
  10765: "Sci-Fi & Fantasy", 10766: "Soap", 10767: "Talk", 10768: "War & Politics",
};

// Never useful for a "one pick for tonight" answer.
const EXCLUDED_TV_GENRES = [10763, 10764, 10766, 10767];

export function normalizeCandidateTitle(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, "and")
    .replace(/^(the|a|an)\s+/, "")
    .replace(/[^a-z0-9]+/g, "");
}

function toCountryCode(country: string): string {
  return countryCodeMap[country.trim().toLowerCase()] ?? country.trim().toUpperCase();
}

function mediaTypesFor(contract: IntentContract): MediaType[] {
  if (contract.format === "film") return ["movie"];
  if (contract.format === "series" || contract.format === "episode") return ["tv"];
  return ["movie", "tv"];
}

function wantsNonMainstream(input: RecommendRequest, contract: IntentContract): boolean {
  return contract.discoveryPreference === "non-mainstream" || input.discoveryMode === "indie" || (input.craziness ?? 0) >= 2;
}

function avoidedGenreIds(input: RecommendRequest, contract: IntentContract): number[] {
  const avoids = new Set([...activeHardAvoidanceKeys(input), ...contract.hardAvoids].map((value) => value.toLowerCase().trim()));
  const ids = new Set<number>();
  for (const avoid of avoids) for (const id of AVOID_GENRES[avoid] ?? []) ids.add(id);
  // A comfort or family request should never surface horror, even when it was not named.
  if (contract.primary === "comfort" || contract.situation.includes("family")) ids.add(27);
  return [...ids];
}

function languageCodes(input: RecommendRequest, contract: IntentContract): string[] {
  const keys = new Set(detectRequestedLanguageKeys(input));
  const contractKey = contract.language?.toLowerCase().trim();
  if (contractKey && LANGUAGE_METADATA[contractKey]) keys.add(contractKey);
  return [...keys].map((key) => LANGUAGE_METADATA[key]?.code).filter((code): code is string => Boolean(code));
}

type ProviderListEntry = { provider_id: number; provider_name: string };

async function userProviderIds(platforms: string[], countryCode: string): Promise<number[]> {
  if (!platforms.length) return [];
  const lists = await Promise.all((["movie", "tv"] as const).map((type) =>
    tmdbFetch<{ results?: ProviderListEntry[] }>(`/watch/providers/${type}?watch_region=${countryCode}&language=en-US`)));
  const ids = new Set<number>();
  for (const entry of lists.flatMap((list) => list?.results ?? [])) {
    if (platforms.some((platform) => isOnUserPlatforms([{ name: entry.provider_name, access: "subscription" }], [platform]))) {
      ids.add(entry.provider_id);
    }
  }
  return [...ids];
}

export function discoverQueries(
  input: RecommendRequest,
  contract: IntentContract,
  countryCode: string,
  providerIds: number[],
): Array<{ mediaType: MediaType; path: string }> {
  const nonMainstream = wantsNonMainstream(input, contract);
  const languages = languageCodes(input, contract);
  const avoidGenres = avoidedGenreIds(input, contract);
  const subscriptionOnly = input.platformFilter === "mine";
  const queries: Array<{ mediaType: MediaType; path: string }> = [];

  for (const mediaType of mediaTypesFor(contract)) {
    const params = new URLSearchParams({
      include_adult: "false",
      language: "en-US",
      watch_region: countryCode,
      with_watch_monetization_types: subscriptionOnly ? "flatrate|free|ads" : "flatrate|free|ads|rent|buy",
    });
    const genres = PRIMARY_GENRES[contract.primary]?.[mediaType];
    if (genres?.length) params.set("with_genres", genres.join("|"));
    const without = mediaType === "tv" ? [...avoidGenres, ...EXCLUDED_TV_GENRES] : avoidGenres;
    if (without.length) params.set("without_genres", [...new Set(without)].join(","));
    if (languages.length) params.set("with_original_language", languages.join("|"));
    if (subscriptionOnly && providerIds.length) params.set("with_watch_providers", providerIds.join("|"));

    // Smaller language lanes have far fewer votes on TMDB; keep the floor low enough to fill a pool.
    const floor = languages.some((code) => code !== "en")
      ? (mediaType === "movie" ? 40 : 15)
      : nonMainstream
        ? (mediaType === "movie" ? 80 : 30)
        : (mediaType === "movie" ? 400 : 150);
    params.set("vote_count.gte", String(floor));

    // Two complementary slices: what is well loved, and what people are watching now.
    for (const sort of ["vote_average.desc", "popularity.desc"]) {
      if (nonMainstream && sort === "popularity.desc") continue;
      const sliceParams = new URLSearchParams(params);
      sliceParams.set("sort_by", sort);
      queries.push({ mediaType, path: `/discover/${mediaType}?${sliceParams.toString()}` });
      if (nonMainstream) {
        const deeper = new URLSearchParams(sliceParams);
        deeper.set("page", "2");
        queries.push({ mediaType, path: `/discover/${mediaType}?${deeper.toString()}` });
      }
    }
  }
  return queries;
}

type DiscoverResult = {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview?: string;
  release_date?: string;
  first_air_date?: string;
  genre_ids?: number[];
  original_language?: string;
  origin_country?: string[];
  vote_average?: number;
  vote_count?: number;
  poster_path?: string | null;
};

function excludedKeys(input: RecommendRequest, contract: IntentContract): Set<string> {
  return new Set([
    ...(input.excludedTitles ?? []),
    ...(input.recentTitles ?? []),
    ...(input.seenTitles ?? []),
    ...(contract.negativeReferences ?? []),
  ].map((title) => normalizeCandidateTitle(title.replace(/\s*\(\d{4}\)\s*$/, ""))).filter(Boolean));
}

function toCandidate(result: DiscoverResult, mediaType: MediaType): RetrievalCandidate | null {
  const title = (result.title ?? result.name ?? "").trim();
  const date = result.release_date ?? result.first_air_date ?? "";
  if (!title || !date) return null;
  return {
    id: result.id,
    mediaType,
    title,
    originalTitle: result.original_title ?? result.original_name,
    year: date.slice(0, 4),
    overview: (result.overview ?? "").trim(),
    genreIds: result.genre_ids ?? [],
    originalLanguage: result.original_language,
    originCountry: result.origin_country,
    voteAverage: result.vote_average ?? 0,
    voteCount: result.vote_count ?? 0,
    posterPath: result.poster_path ?? null,
  };
}

// Interleaves the slices so neither "classics" nor "trending" dominates the top of the pool, and
// rotates by a per-request seed so repeated asks do not always show the model the same order.
function interleave(slices: RetrievalCandidate[][], seed: number): RetrievalCandidate[] {
  const rotated = slices.map((slice) => {
    if (slice.length < 2) return slice;
    const offset = seed % Math.min(slice.length, 10);
    return [...slice.slice(offset), ...slice.slice(0, offset)];
  });
  const out: RetrievalCandidate[] = [];
  const max = Math.max(0, ...rotated.map((slice) => slice.length));
  for (let i = 0; i < max; i += 1) for (const slice of rotated) if (slice[i]) out.push(slice[i]);
  return out;
}

function seedFor(input: RecommendRequest): number {
  const source = input.runId ?? `${Date.now()}`;
  let hash = 0;
  for (let i = 0; i < source.length; i += 1) hash = (hash * 31 + source.charCodeAt(i)) >>> 0;
  return hash;
}

export async function retrieveCandidates(input: RecommendRequest, contract: IntentContract, country: string): Promise<RetrievalResult> {
  const countryCode = toCountryCode(country || "GB");
  const subscriptionOnly = input.platformFilter === "mine";
  const providerIds = subscriptionOnly ? await userProviderIds(input.platforms ?? [], countryCode) : [];
  // "My services" with no services TMDB recognises cannot be honoured by discover; let the legacy
  // chain handle it (it returns an honest no-subscription-match state).
  if (subscriptionOnly && providerIds.length === 0) return { candidates: [], providerIds, queries: [] };

  const queries = discoverQueries(input, contract, countryCode, providerIds);
  const responses = await Promise.all(queries.map((query) => tmdbFetch<{ results?: DiscoverResult[] }>(query.path)));

  const excluded = excludedKeys(input, contract);
  const avoidedLanguages = detectAvoidedLanguageKeys(input).map((key) => LANGUAGE_METADATA[key]?.code).filter(Boolean);
  const seen = new Set<string>();
  const slices = responses.map((response, index) => {
    const slice: RetrievalCandidate[] = [];
    for (const result of response?.results ?? []) {
      const candidate = toCandidate(result, queries[index].mediaType);
      if (!candidate) continue;
      const key = `${candidate.mediaType}:${candidate.id}`;
      if (seen.has(key)) continue;
      if (excluded.has(normalizeCandidateTitle(candidate.title)) || (candidate.originalTitle && excluded.has(normalizeCandidateTitle(candidate.originalTitle)))) continue;
      if (candidate.originalLanguage && avoidedLanguages.includes(candidate.originalLanguage)) continue;
      seen.add(key);
      slice.push(candidate);
    }
    return slice;
  });

  return {
    candidates: interleave(slices, seedFor(input)).slice(0, MAX_PROMPT_CANDIDATES),
    providerIds,
    queries: queries.map((query) => query.path),
  };
}

function candidateLine(candidate: RetrievalCandidate, index: number): string {
  const kind = candidate.mediaType === "movie" ? (candidate.genreIds.includes(99) ? "Documentary" : "Film") : "Series";
  const genres = candidate.genreIds.map((id) => GENRE_NAMES[id]).filter(Boolean).slice(0, 3).join("/");
  const overview = candidate.overview.length > 160 ? `${candidate.overview.slice(0, 157)}...` : candidate.overview;
  return `${index + 1}. ${candidate.title} (${candidate.year}) | ${kind} | ${genres || "—"} | lang ${candidate.originalLanguage ?? "?"} | ${candidate.voteAverage.toFixed(1)}/10 | ${overview}`;
}

export function candidatePoolPromptBlock(candidates: RetrievalCandidate[]): string {
  return `

CANDIDATE POOL — this overrides any instruction above about which titles you may choose.
Every title below is real and verified as available in the viewer's region. You MUST choose every pick from this list only.
- Copy the title and year exactly as written in the list. Never return a title that is not listed, even if you think it fits better.
- Pick the candidates whose tone and emotional effect best match the request, not simply the highest rated.
- If several candidates fit, prefer the one that best answers the stated mood over the most famous one.
- hiddenTitles and alternatives may name other titles, but prefer titles from this list.

${candidates.map(candidateLine).join("\n")}
`;
}

export type BoundPick = { pick: RawRecommendation; candidate: RetrievalCandidate };

// Maps each model pick back onto the pool. Title must match (display or original title); a year
// that is present must be within one year. Unmatched picks are returned as rejections.
export function bindToCandidates(batch: RawRecommendation[], candidates: RetrievalCandidate[]): {
  bound: BoundPick[];
  rejected: Array<{ title: string; reasons: string[] }>;
} {
  const bound: BoundPick[] = [];
  const rejected: Array<{ title: string; reasons: string[] }> = [];
  const used = new Set<string>();
  for (const pick of batch) {
    const key = normalizeCandidateTitle(pick.title ?? "");
    const year = parseInt(pick.year ?? "", 10);
    const match = candidates.find((candidate) => {
      const titleMatches = normalizeCandidateTitle(candidate.title) === key ||
        Boolean(candidate.originalTitle && normalizeCandidateTitle(candidate.originalTitle) === key);
      const yearMatches = isNaN(year) || Math.abs(parseInt(candidate.year, 10) - year) <= 1;
      return titleMatches && yearMatches;
    });
    if (!match) {
      rejected.push({ title: pick.title, reasons: ["retrieval: title not in verified candidate pool"] });
      continue;
    }
    const usedKey = `${match.mediaType}:${match.id}`;
    if (used.has(usedKey)) continue;
    used.add(usedKey);
    const format: RawRecommendation["format"] = match.mediaType === "tv"
      ? (pick.format === "Episode" ? "Episode" : "Series")
      : (match.genreIds.includes(99) ? "Documentary" : "Film");
    bound.push({ pick: { ...pick, title: match.title, year: match.year, format }, candidate: match });
  }
  return { bound, rejected };
}
