// Client-safe decision-model helpers: error copy, percentages and the composer
// invocation detector. No zod or node imports here.

export const DECISION_ERROR_KINDS = [
  "setup",
  "auth",
  "quota",
  "timeout",
  "network",
  "endpoint",
  "server",
  "response",
  "unknown",
] as const;

export type DecisionErrorKind = (typeof DECISION_ERROR_KINDS)[number];

export type DecisionError = {
  kind: DecisionErrorKind;
  message: string;
};

export type DecisionDetectorConfig = {
  configured: boolean;
  detectorEnabled: boolean;
};

/** Whether the composer detector has a configured model and is on in settings. */
export function detectorActive(config: DecisionDetectorConfig | null | undefined): boolean {
  return config?.configured === true && config.detectorEnabled === true;
}

export function decisionErrorCopy(error: DecisionError): {
  title: string;
  hint: string;
  settings: boolean;
} {
  switch (error.kind) {
    case "auth":
      return {
        title: "The decision endpoint rejected the API key",
        hint: "Update the Decision API key in Settings → Plugins → Orchestrate → Decision model.",
        settings: true,
      };
    case "quota":
      return {
        title: "The decision model has no quota left",
        hint: "Top up the account or switch keys, then press Retry.",
        settings: false,
      };
    case "timeout":
      return {
        title: "The decision model didn't answer in time",
        hint: "Retry; the endpoint may be busy.",
        settings: false,
      };
    case "network":
      return {
        title: "Couldn't reach the decision endpoint",
        hint: "Check the base URL and that the gateway is running.",
        settings: true,
      };
    case "setup":
      return {
        title: "Orchestrate's decision model needs setup",
        hint: "Add the Decision API key in Settings → Plugins → Orchestrate → Decision model. The model is optional; Orchestrate works without it.",
        settings: true,
      };
    case "endpoint":
      return {
        title: "The decision endpoint refused the request",
        hint: "Check the base URL and model id in Settings → Plugins → Orchestrate → Decision model.",
        settings: true,
      };
    case "server":
      return {
        title: "The decision endpoint failed",
        hint: "Retry in a moment.",
        settings: false,
      };
    case "response":
      return {
        title: "This endpoint/model is not answering as a System One decision model",
        hint: "Use an endpoint and model that speak System One (for example https://api.typesafe.ai/v1 with jev-latest, or your gateway's decision model), not a chat model id, then press Test decision model again.",
        settings: true,
      };
    default:
      return {
        title: "The decision model failed",
        hint: "Retry, or check Settings → Plugins → Orchestrate → Decision model.",
        settings: true,
      };
  }
}

/** Compact copy for tight composer tooltips (no raw upstream payloads). */
export function decisionTooltipCopy(error: DecisionError): { title: string; hint: string } {
  switch (error.kind) {
    case "auth":
      return { title: "API key was rejected", hint: "Update it in Settings → Orchestrate → Decision model." };
    case "quota":
      return { title: "Decision model has no quota left", hint: "Add credits or switch keys in Settings." };
    case "timeout":
      return { title: "Decision model timed out", hint: "Retry in a moment." };
    case "network":
      return { title: "Decision endpoint is unreachable", hint: "Check the base URL and gateway in Settings." };
    case "setup":
      return { title: "Decision model not configured", hint: "Add the API key in Settings → Orchestrate." };
    case "endpoint":
      return { title: "Decision endpoint refused the request", hint: "Check the base URL and model in Settings." };
    case "server":
      return { title: "Decision endpoint failed", hint: "Retry in a moment." };
    case "response":
      return { title: "Endpoint is not a System One model", hint: "Check endpoint and model in Settings." };
    default:
      return { title: "Decision model failed", hint: "Retry or check Settings → Orchestrate." };
  }
}

export function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

// Composer invocation text: `/orchestrate` or an explicit intent phrase.
// A bare mention like "implement orchestrate" is deliberately not a trigger.
const INVOCATION_PATTERNS: readonly { source: string; flags: string }[] = [
  { source: "(^|\\s)\\/orchestrate(?=\\s|$)", flags: "gi" },
  {
    source:
      "\\b(?:please\\s+)?(?:use|run|invoke|call)\\s+(?:the\\s+)?orchestrate(?:\\s+plugin)?(?:\\s+(?:to|for))?(?=\\s|$|[.,:;!?])",
    flags: "gi",
  },
  {
    source: "\\b(?:via|with|using)\\s+(?:the\\s+)?orchestrate(?:\\s+plugin)?(?=\\s|$|[.,:;!?])",
    flags: "gi",
  },
  { source: "(^|[\\n.!?]\\s*)(?:please\\s+)?orchestrate\\s+(?:this|it)(?=\\s|$|[.,:;!?])", flags: "gim" },
];

export function isOrchestrateInvocation(text: string): boolean {
  if (text.trim() === "") return false;
  return INVOCATION_PATTERNS.some(({ source, flags }) => new RegExp(source, flags).test(text));
}

/** Text spans to delete when the human chooses "send directly". */
export function invocationRemovalSpans(text: string): Array<[number, number]> {
  const raw: Array<[number, number]> = [];
  for (const { source, flags } of INVOCATION_PATTERNS) {
    const regex = new RegExp(source, flags);
    for (const match of text.matchAll(regex)) {
      if (match.index === undefined) continue;
      let start = match.index;
      // Slash and line-anchored patterns capture a prefix that must stay.
      if (source.startsWith("(^|\\s)") && match[1] !== undefined) start += match[1].length;
      if (source.startsWith("(^|[\\n.!?])") && match[1] !== undefined) start += match[1].length;
      let end = match.index + match[0].length;
      // Consume a trailing separator so "use orchestrate to fix" and "use orchestrate: fix" -> "fix".
      if (text[end] === ":" || text[end] === ";" || text[end] === "," || text[end] === "." || text[end] === "-" || text[end] === "–" || text[end] === "—") {
        end += 1;
      }
      if (text[end] === " " || text[end] === "\t") end += 1;
      if (end > start) raw.push([start, end]);
    }
  }
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const span of raw) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  return merged;
}

type RangeMention = { from: number; to: number };

/**
 * Remove `/orchestrate` or an explicit "use orchestrate" phrase from a composer
 * draft while keeping plain mentions' offsets valid. Mentions overlapping a
 * removed span are dropped instead of pointing at the wrong text.
 */
export function stripOrchestrateInvocation<T extends RangeMention>(
  text: string,
  mentions: readonly T[],
): { text: string; mentions: T[] } {
  const spans = invocationRemovalSpans(text);
  if (spans.length === 0) return { text, mentions: [...mentions] };

  let nextText = "";
  let cursor = 0;
  for (const [start, end] of spans) {
    nextText += text.slice(cursor, start);
    cursor = end;
  }
  nextText += text.slice(cursor);

  const nextMentions: T[] = [];
  for (const mention of mentions) {
    const overlaps = spans.some(([start, end]) => mention.from < end && mention.to > start);
    if (overlaps) continue;
    const removedBefore = spans.reduce(
      (sum, [start, end]) => (end <= mention.from ? sum + (end - start) : sum),
      0,
    );
    nextMentions.push({
      ...mention,
      from: mention.from - removedBefore,
      to: mention.to - removedBefore,
    });
  }
  return { text: nextText, mentions: nextMentions };
}

export const ORCHESTRATE_COMMAND = "/orchestrate";

export type OrchestrateCommandMention = {
  kind: "command";
  trigger: "/";
  name: "orchestrate";
  source: "skill";
  origin: "user";
  label: "orchestrate";
  argumentHint: null;
  from: number;
  to: number;
};

type CommandMentionLike = { from: number; to: number; kind?: string; name?: string };

/** Span of a leading `/orchestrate` command word in composer text, if any. */
export function orchestrateCommandSpan(text: string): { from: number; to: number } | null {
  if (!text.startsWith(ORCHESTRATE_COMMAND)) return null;
  const next = text[ORCHESTRATE_COMMAND.length];
  if (next !== undefined && !/\s/.test(next)) return null;
  return { from: 0, to: ORCHESTRATE_COMMAND.length };
}

/**
 * Ensure a leading `/orchestrate` draft carries the skill command pill, so
 * providers with deferred skills (Pi turns a single mention into `/skill:<name>`)
 * expand it instead of receiving raw text. Returns null when the draft already
 * has the pill, has an overlapping mention, or does not start with the command.
 */
export function withOrchestrateCommandMention<T extends CommandMentionLike>(
  text: string,
  mentions: readonly T[],
): { text: string; mentions: readonly (T | OrchestrateCommandMention)[] } | null {
  const span = orchestrateCommandSpan(text);
  if (span === null) return null;
  if (
    mentions.some(
      (mention) =>
        mention.kind === "command" &&
        mention.name === "orchestrate" &&
        mention.from === span.from &&
        mention.to === span.to,
    )
  ) {
    return null;
  }
  if (mentions.some((mention) => mention.from < span.to && mention.to > span.from)) return null;
  const mention: OrchestrateCommandMention = {
    kind: "command",
    trigger: "/",
    name: "orchestrate",
    source: "skill",
    origin: "user",
    label: "orchestrate",
    argumentHint: null,
    ...span,
  };
  return { text, mentions: [mention, ...mentions] };
}

/** Add `/orchestrate ` to a draft while shifting mention offsets. */
export function addOrchestrateInvocation<T extends RangeMention>(
  text: string,
  mentions: readonly T[],
): { text: string; mentions: T[] } {
  const prefix = "/orchestrate ";
  const leading = text.match(/^\s*/)?.[0].length ?? 0;
  const body = text.slice(leading);
  const shift = prefix.length - leading;
  return {
    text: prefix + body,
    mentions: mentions.map((mention) => ({
      ...mention,
      from: mention.from + shift,
      to: mention.to + shift,
    })),
  };
}

/** Delay before the next proactive suggestion check: debounce plus throttle since the last start. */
export function suggestionDelayMs(args: {
  now: number;
  lastStartedAt: number;
  throttleMs: number;
  debounceMs: number;
}): number {
  const sinceLast = args.lastStartedAt + args.throttleMs - args.now;
  return Math.max(0, args.debounceMs, sinceLast);
}
