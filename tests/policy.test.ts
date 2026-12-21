import { strict as assert } from "node:assert";
import { test } from "node:test";
import { hasNameMarker } from "../src/policy/filename.ts";
import { ReferenceProtectPlugin } from "../src/policy/reference-plugin.ts";
import type { AssetCandidate } from "../src/policy/contract.ts";
import { LIGHTROOM_LABEL, type PhotoClassificationConfig } from "../src/policy/classification.ts";
import { evaluatePublishGate, type GateInput, type YellowConfirmation } from "../src/policy/gate.ts";
import type { EligibilityDecision } from "../src/policy/contract.ts";

const classification: PhotoClassificationConfig = {
  forbidden: { filename: ["Rot", "Red"], lightroomLabel: [LIGHTROOM_LABEL.forbidden, "Rot"] },
  anonymous: { filename: ["Gelb", "Yellow"], lightroomLabel: [LIGHTROOM_LABEL.anonymous, "Gelb"] },
};

function plugin(options: { holdUnlabeled?: boolean; config?: PhotoClassificationConfig } = {}): ReferenceProtectPlugin {
  return new ReferenceProtectPlugin(options.config ?? classification, options.holdUnlabeled ?? false);
}

function asset(filename: string, labels: string[] = [], provenanceKnown = true): AssetCandidate {
  return {
    assetId: "as_test",
    filename,
    metadataLabels: () => labels,
    provenanceKnown,
  };
}

function decision(classification: EligibilityDecision["classification"], assetId = "as_test"): EligibilityDecision {
  return {
    assetId,
    classification,
    reasonCode: "test",
    policyVersion: "2:test-policy@hold",
    pluginId: "reference-protect",
  };
}

// ---------------------------------------------------------------- filenames

const redName = (name: string): boolean => hasNameMarker(name, "Rot") || hasNameMarker(name, "Red");
const yellowName = (name: string): boolean => hasNameMarker(name, "Gelb") || hasNameMarker(name, "Yellow");

test("red filename variants are detected", () => {
  for (const name of [
    "motiv-Rot.jpg",
    "motiv-ROT-2.JPEG",
    "motiv–rot–02.jpg",
    "IMG_Red_01.jpg",
    "motiv-rot-extra.final.jpg",
    "Motiv‐ＲＯＴ‐01.jpg",
  ]) {
    assert.equal(redName(name), true, name);
  }
});

test("substrings that are not a marker token do not block", () => {
  assert.equal(redName("Brot.jpg"), false);
  assert.equal(redName("Rotwein-01.jpg"), false);
  assert.equal(yellowName("Gelände.jpg"), false);
});

test("yellow filename detected, marker independent of extension", () => {
  assert.equal(yellowName("motiv-gelb-02.jpg"), true);
  assert.equal(yellowName("motiv-YELLOW.jpg"), true);
  assert.equal(hasNameMarker("a-Gelb-b-c.JPG", "gelb"), true);
});

test("a marker with a Unicode dash or padding matches like the filename side", () => {
  assert.equal(hasNameMarker("motiv–rot–02.jpg", "Rot"), true);
  assert.equal(hasNameMarker("–Rot–01.jpg", "–Rot"), true);
  assert.equal(hasNameMarker("motiv-rot-02.jpg", "  Rot  "), true);
  assert.equal(hasNameMarker("motiv-rot-02.jpg", "ＲＯＴ"), true);
  assert.equal(hasNameMarker("motiv-rot-02.jpg", "  "), false);
});

// ------------------------------------------------------------------ plugin

test("red filename blocks before metadata is ever read", () => {
  let called = false;
  const result = plugin().evaluate({
    assetId: "as_1",
    filename: "motiv-Rot.jpg",
    metadataLabels: () => {
      called = true;
      return ["Rot"];
    },
    provenanceKnown: true,
  });
  assert.equal(result.classification, "red");
  assert.equal(result.reasonCode, "filename_forbidden");
  assert.equal(called, false);
});

test("the German minus-prefix convention and the English XMP label agree", () => {
  const protection = plugin();
  assert.equal(protection.evaluate(asset("-Rot-01.jpg")).reasonCode, "filename_forbidden");
  assert.equal(protection.evaluate(asset("-Gelb-01.jpg")).reasonCode, "filename_anonymous");
  assert.equal(protection.evaluate(asset("neutral.jpg", [LIGHTROOM_LABEL.forbidden])).reasonCode, "metadata_forbidden");
  assert.equal(protection.evaluate(asset("neutral.jpg", [LIGHTROOM_LABEL.anonymous])).reasonCode, "metadata_anonymous");
});

test("embedded red blocks even with neutral filename", () => {
  assert.equal(plugin().evaluate(asset("neutral.jpg", ["Red"])).classification, "red");
  assert.equal(plugin().evaluate(asset("neutral.jpg", ["rot"])).classification, "red");
});

test("XMP labels are trimmed before matching", () => {
  assert.equal(plugin().evaluate(asset("neutral.jpg", [" Red "])).classification, "red");
  assert.equal(plugin().evaluate(asset("neutral.jpg", ["Yellow\t"])).classification, "yellow");
  assert.equal(plugin().evaluate(asset("neutral.jpg", ["  "])).classification, "green");
});

test("forbidden wins over anonymous in any combination", () => {
  assert.equal(plugin().evaluate(asset("motiv-gelb.jpg", ["Red"])).classification, "red");
  assert.equal(plugin().evaluate(asset("motiv-rot.jpg", ["Yellow"])).classification, "red");
  // Same marker mapped in both classes: the forbidden class still wins.
  const overlapping: PhotoClassificationConfig = {
    forbidden: { filename: ["Rot"], lightroomLabel: ["Red"] },
    anonymous: { filename: ["Rot"], lightroomLabel: ["Red"] },
  };
  assert.equal(plugin({ config: overlapping }).evaluate(asset("neutral.jpg", ["Red"])).classification, "red");
  assert.equal(plugin({ config: overlapping }).evaluate(asset("motiv-Rot.jpg")).classification, "red");
});

test("unknown provenance is held", () => {
  assert.equal(plugin().evaluate(asset("neutral.jpg", [], false)).classification, "unknown");
});

test("holding unlabeled images can never be green", () => {
  const held = plugin({ holdUnlabeled: true });
  const result = held.evaluate(asset("neutral.jpg", []));
  assert.equal(result.classification, "unknown");
  assert.equal(result.reasonCode, "unlabeled_held");
  // red from the filename still wins over the hold
  assert.equal(held.evaluate(asset("motiv-Rot.jpg", [])).classification, "red");
  // a mapped marker is still classified, not held
  assert.equal(held.evaluate(asset("neutral.jpg", ["Yellow"])).classification, "yellow");
});

test("configured classification with no marker is a normal candidate", () => {
  assert.equal(plugin().evaluate(asset("neutral.jpg", [])).classification, "green");
});

test("unreadable metadata is held privately", () => {
  const result = plugin().evaluate({
    assetId: "as_1",
    filename: "neutral.jpg",
    metadataLabels: () => {
      throw new Error("damaged");
    },
    provenanceKnown: true,
  });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reasonCode, "metadata_unreadable");
});

test("policy version changes with the config or the hold setting", () => {
  const base = plugin().evaluate(asset("x.jpg", [])).policyVersion;
  const changed: PhotoClassificationConfig = {
    ...classification,
    anonymous: { ...classification.anonymous, filename: ["Gelb"] },
  };
  assert.notEqual(base, plugin({ config: changed }).evaluate(asset("x.jpg", [])).policyVersion);
  assert.notEqual(base, plugin({ holdUnlabeled: true }).evaluate(asset("x.jpg", [])).policyVersion);
});

// -------------------------------------------------------------------- gate

function post(overrides: Partial<GateInput["post"]> = {}): GateInput["post"] {
  return { draftId: "dr_1", revision: 3, caption: "Ein Spielbericht", altTexts: ["Alt"], personTags: [], ...overrides };
}

function confirmation(overrides: Partial<YellowConfirmation> = {}): YellowConfirmation {
  return {
    confirmedAt: "2026-12-16T10:00:00Z",
    confirmedBy: "human",
    draftId: "dr_1",
    revision: 3,
    assetVersions: { as_test: "2:test-policy@hold" },
    statement: "no_depicted_person_named",
    ...overrides,
  };
}

test("green post is allowed", () => {
  const result = evaluatePublishGate({ decisions: [decision("green")], post: post() });
  assert.equal(result.allowed, true);
  assert.equal(result.state, "green");
});

test("red and unknown assets block", () => {
  const red = evaluatePublishGate({ decisions: [decision("red")], post: post() });
  assert.equal(red.allowed, false);
  assert.equal(red.blockers[0]?.code, "asset_red");
  const unknown = evaluatePublishGate({ decisions: [decision("unknown")], post: post() });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.blockers[0]?.code, "asset_unknown");
});

test("yellow requires manual confirmation, then allows", () => {
  const without = evaluatePublishGate({ decisions: [decision("yellow")], post: post() });
  assert.equal(without.allowed, false);
  assert.equal(without.needsManualConfirmation, true);
  assert.ok(without.blockers.some((b) => b.code === "yellow_confirmation_required"));

  const withConfirmation = evaluatePublishGate({
    decisions: [decision("yellow")],
    post: post(),
    yellowConfirmation: confirmation(),
  });
  assert.equal(withConfirmation.allowed, true);
});

test("stale yellow confirmation (revision or asset version) is rejected", () => {
  const staleRevision = evaluatePublishGate({
    decisions: [decision("yellow")],
    post: post(),
    yellowConfirmation: confirmation({ revision: 2 }),
  });
  assert.equal(staleRevision.allowed, false);
  assert.ok(staleRevision.blockers.some((b) => b.code === "yellow_confirmation_stale"));

  const staleVersion = evaluatePublishGate({
    decisions: [decision("yellow")],
    post: post(),
    yellowConfirmation: confirmation({ assetVersions: { as_test: "old" } }),
  });
  assert.equal(staleVersion.allowed, false);
});

test("yellow post with person tags, collaborators or handle is blocked", () => {
  for (const tags of [
    [{ handle: "person", role: "image_tag" as const, assetId: "as_test" }],
    [{ handle: "person", role: "collaborator" as const }],
    [{ handle: "person", role: "mention" as const }],
  ]) {
    const result = evaluatePublishGate({
      decisions: [decision("yellow")],
      post: post({ personTags: tags }),
      yellowConfirmation: confirmation(),
    });
    assert.equal(result.allowed, false);
  }
  const handle = evaluatePublishGate({
    decisions: [decision("yellow")],
    post: post({ caption: "Danke @max.mustermann" }),
    yellowConfirmation: confirmation(),
  });
  assert.equal(handle.allowed, false);
});

test("advisory name leak blocks despite manual confirmation", () => {
  const result = evaluatePublishGate({
    decisions: [decision("yellow")],
    post: post(),
    yellowConfirmation: confirmation(),
    advisor: { check: () => ({ suspectedNameLeak: true, reasons: ["caption names a person"] }) },
  });
  assert.equal(result.allowed, false);
  assert.ok(result.blockers.some((b) => b.code === "yellow_advisor_flag"));
});

test("an agent-supplied allowed boolean is ignored", () => {
  const forged = {
    decisions: [decision("red")],
    post: post(),
    allowed: true,
    approved: true,
  } as unknown as GateInput;
  const result = evaluatePublishGate(forged);
  assert.equal(result.allowed, false);
});

test("stale policy decision is detected against expected versions", () => {
  const result = evaluatePublishGate({
    decisions: [decision("green")],
    post: post(),
    expectedVersions: { as_test: "older-version" },
  });
  assert.equal(result.allowed, false);
  assert.ok(result.blockers.some((b) => b.code === "stale_policy"));
});
