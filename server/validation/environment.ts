import path from "node:path";

export interface MinimalEnvironmentInput {
  readonly home: string;
  readonly temp: string;
  readonly executableDirectory: string;
  readonly runtimeDirectory?: string;
  readonly source?: Readonly<NodeJS.ProcessEnv>;
}

export function createMinimalEnvironment(
  input: MinimalEnvironmentInput,
): Readonly<NodeJS.ProcessEnv> {
  const source = input.source ?? process.env;
  return Object.freeze({
    HOME: input.home,
    LANG: source.LANG && /^[A-Za-z0-9_.@-]{1,64}$/.test(source.LANG) ? source.LANG : "C.UTF-8",
    LC_ALL: "C",
    NO_COLOR: "1",
    PATH: [
      input.executableDirectory,
      input.runtimeDirectory ?? path.dirname(process.execPath),
      "/usr/bin",
      "/bin",
    ].join(path.delimiter),
    TMPDIR: input.temp,
  });
}
