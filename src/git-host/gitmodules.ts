import { Option } from "effect";
import { gitHost } from "jive-abstract-resource-provider-git-host";

interface Submodule {
  path?: string;
  id?: string;
}

const section = /^\[submodule[ \t]+"([^"\\]+)"\][ \t]*(?:[#;].*)?$/i;
const assignment = /^([a-z][a-z0-9-]*)[ \t]*=[ \t]*(.*)$/i;
const remote = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/;

export function validGitPath(path: string): boolean {
  return !/[\x00-\x1f\x7f\\\ufffd]/.test(path) && !/^[a-z]:/i.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

// Accept the literal forms Git writes. Never reinterpret an escape or continuation as another assignment.
function literal(value: string): string | undefined {
  if (value.startsWith('"')) return /^"([^"\\]*)"[ \t]*(?:[#;].*)?$/.exec(value)?.[1];
  const comment = value.search(/[#;]/);
  const text = (comment < 0 ? value : value.slice(0, comment)).replace(/[ \t]+$/, "");
  return /["\\]/.test(text) ? undefined : text;
}

/** Only paths from the root .gitmodules blob can identify gitlinks. A URL is data, never a request destination. */
export function submoduleRepositories(contents: string): Option.Option<ReadonlyMap<string, string>> {
  if (contents.includes("\0")) return Option.none();
  const modules = new Map<string, Submodule>();
  let current: Submodule | undefined;
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.replace(/^[ \t]+/, "");
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.includes("\r")) return Option.none();
    if (line.startsWith("[")) {
      const name = section.exec(line)?.[1];
      if (!name || !validGitPath(name) || modules.has(name)) return Option.none();
      current = {};
      modules.set(name, current);
      continue;
    }
    const field = assignment.exec(line);
    if (!field || !current) return Option.none();
    const key = field[1]!.toLowerCase();
    const value = literal(field[2]!);
    if (value === undefined) return Option.none();
    if (key === "path") {
      if (current.path !== undefined || !validGitPath(value)) return Option.none();
      current.path = value;
    } else if (key === "url") {
      const target = remote.exec(value)?.[1];
      const repository = target && gitHost.resourceTypes.repository.id.parse(target);
      if (current.id !== undefined || !repository) return Option.none();
      current.id = repository.id;
    }
  }
  const paths = new Map<string, string>();
  for (const { path, id } of modules.values()) {
    if (!path || !id || paths.has(path)) return Option.none();
    paths.set(path, id);
  }
  return Option.some(paths);
}
