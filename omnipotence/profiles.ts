import { resolve } from "node:path";
import type {
  CreateProfiles,
  JsonValue,
  ProfileDocument,
  ProfileRecord,
  ProfileScope,
} from "./contract.ts";
import { emptyProfile, jsonValueOf, mergePatch, objectRecord, stableJson } from "./schema.ts";

const profileFields: Record<string, true> = {
  schema: true,
  instructions: true,
  tools: true,
  processes: true,
  metadata: true,
};

function validateProfile(value: unknown, path = "profile"): ProfileDocument {
  const profile = objectRecord(jsonValueOf(value, path), path);
  for (const key of Object.keys(profile)) {
    if (!Object.hasOwn(profileFields, key)) throw new TypeError(`${path}.${key}: unknown field`);
  }
  if (profile.schema !== 1) throw new TypeError(`${path}.schema: expected 1`);
  if (profile.instructions !== undefined) {
    if (
      !Array.isArray(profile.instructions) ||
      !profile.instructions.every((entry) => typeof entry === "string")
    ) {
      throw new TypeError(`${path}.instructions: expected string array`);
    }
  }
  for (const field of ["tools", "processes", "metadata"] as const) {
    if (profile[field] !== undefined) objectRecord(profile[field], `${path}.${field}`);
  }
  return profile;
}

function profileRoot(scope: ProfileScope, projectRoot: string): string {
  return scope === "user" ? "" : resolve(projectRoot);
}

function mergeProfile(current: ProfileRecord | null, patch: JsonValue): ProfileDocument {
  return validateProfile(mergePatch(current?.document ?? emptyProfile(), patch));
}

export const createProfiles: CreateProfiles = ({ store }) => {
  function read(scope: ProfileScope, projectRoot: string): ProfileRecord | null {
    return store.getProfile(scope, profileRoot(scope, projectRoot));
  }

  return {
    validate(document) {
      return validateProfile(document);
    },
    read,
    write(scope, projectRoot, document) {
      return store.writeProfile(scope, profileRoot(scope, projectRoot), validateProfile(document));
    },
    merge(scope, projectRoot, patch) {
      return store.writeProfile(scope, profileRoot(scope, projectRoot), (current) =>
        mergeProfile(current, patch),
      );
    },
    previewMerge(scope, projectRoot, patch) {
      return mergeProfile(read(scope, projectRoot), patch);
    },
    snapshot(projectRoot, defaults, runPatch) {
      let effective: JsonValue = validateProfile(defaults, "profile.defaults");
      const user = read("user", "");
      if (user) effective = mergePatch(effective, user.document);
      const project = read("project", projectRoot);
      if (project) effective = mergePatch(effective, project.document);
      effective = mergePatch(effective, validateProfile(runPatch, "profile.run"));
      return {
        effective: validateProfile(effective, "profile.effective"),
        userprofileversion: user?.version ?? null,
        projectprofileversion: project?.version ?? null,
      };
    },
    render(profile) {
      return `omnipotence profile\n${stableJson(validateProfile(profile))}`;
    },
  };
};
