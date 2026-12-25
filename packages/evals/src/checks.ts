import type { Check } from "./types.ts";

export function textAvoids(pattern: RegExp, name = `text avoids ${pattern}`): Check {
  return {
    name,
    run: (run) => {
      const match = pattern.exec(run.text);
      return match ? `text contains ${JSON.stringify(match[0])}` : undefined;
    },
  };
}

export function maxChars(limit: number): Check {
  return {
    name: `at most ${limit} chars`,
    run: (run) =>
      run.text.length <= limit
        ? undefined
        : `${run.text.length} chars: ${run.text.slice(0, 120)}...`,
  };
}

export function maxSentences(limit: number): Check {
  return {
    name: `at most ${limit} sentences`,
    run: (run) => {
      const count = run.text.split(/[.!?]+(?:\s|$)/).filter((s) => s.trim().length > 2).length;
      return count <= limit ? undefined : `${count} sentences`;
    },
  };
}

/** The house style: no em or en dashes and no spaced hyphens. */
export function noDashes(): Check {
  return textAvoids(/[—–]|\s-\s/, "no dashes");
}

export function aiText(): Check {
  return {
    name: "model wrote the text",
    run: (run) =>
      run.source === "ai" && run.text !== "" ? undefined : `source ${run.source}, text ${run.text}`,
  };
}
