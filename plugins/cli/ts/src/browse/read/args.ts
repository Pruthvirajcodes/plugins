export type Options = Record<string, unknown>;

export const MAX_STDIN = 1024 * 1024;
export const HTTP_ONLY = ["llms", "require_md", "raw", "fast"];
export const ALIASES = { "-s": "--selector" };

export const URL_FLAGS: Readonly<Record<string, "bool" | "value">> = {
  "--raw": "bool",
  "--require-md": "bool",
  "--llms": "value",
  "--outline": "bool",
  "--filter": "value",
  "--timeout": "value",
  "--fast": "bool",
};

export function flags(): Record<string, "bool" | "value" | "multi"> {
  return {
    ...URL_FLAGS,
    "--http": "bool",
    "--auto": "bool",
    "--lean": "bool",
    "--stdin": "bool",
    "--links": "value",
    "--limit": "value",
    "--selector": "value",
    "--list": "bool",
    "--scroll": "bool",
    "--match": "value",
    "--data": "bool",
    "--fields": "value",
    "--where": "multi",
    "--block": "value",
    "--nav": "bool",
  };
}

export function readsStdin(options: Options, positional: readonly string[]): boolean {
  return Boolean(options["stdin"] || positional.includes("-"));
}

export function relative(url: string): boolean {
  return ["/", "./", "../", "?", "#"].some((start) => url.startsWith(start)) && !url.startsWith("//");
}

export function fetchOnly(options: Options): boolean {
  return Boolean(options["http"] || HTTP_ONLY.some((name) => options[name]));
}

export function singleFetch(options: Options, positional: readonly string[]): boolean {
  return positional.length === 1 && positional[0] !== "-" && !options["stdin"] && options["links"] === undefined && fetchOnly(options);
}

export function runsLocally(options: Options, positional: readonly string[]): boolean {
  const wants = positional.length > 0 || Boolean(options["stdin"]) || options["links"] !== undefined;
  return wants && options["links"] === undefined && fetchOnly(options) && !positional.some(relative);
}
