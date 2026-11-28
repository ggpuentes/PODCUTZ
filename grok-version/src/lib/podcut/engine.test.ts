import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "./analyze.ts";
import { markObviousRetakes, splitPhrases } from "./detect.ts";
import { similarity } from "./text.ts";
import type { TrackEnergy, Word } from "./types.ts";
import { capSfx, parseSfxJson, sfxTable } from "./sfx.ts";

function energy(db: number[], ref = -18): TrackEnergy {
  return { db: Float32Array.from(db), frameMs: 1000, refDbfs: ref };
}

function word(text: string, start: number, end: number, track = 0): Word {
  return { text, start, end, prob: 1, speaker: track === 0 ? "Ana" : "Luis", track };
}

test("similarity is 1 for the same tokens and low for unrelated ones", () => {
  assert.equal(similarity(["una", "tarde"], ["una", "tarde"]), 1);
  assert.ok(similarity(["el", "ano", "pasado"], ["fuimos", "al", "cine"]) < 0.5);
});

test("literal retake is marked and the last take is kept", () => {
  const words = [
    word("una", 0.1, 0.4),
    word("tarde", 0.4, 0.8),
    word("comun", 0.8, 1.2),
    word("una", 1.6, 1.9),
    word("tarde", 1.9, 2.3),
    word("comun", 2.3, 2.8),
  ];
  const utts = markObviousRetakes(splitPhrases(words, 0.35, []), 4);
  assert.equal(utts.length, 2);
  assert.equal(utts[0]!.dropped, true);
  assert.equal(utts[1]!.dropped, false);
  assert.equal(utts[1]!.takeTotal, 2);
  assert.equal(utts[1]!.takeIndex, 2);
});

test("segments cover the timeline without gaps and do not cut the final take", () => {
  const db = [0, 0, -40, -40, -40, 0, 0, 0];
  const words = [
    word("el", 0.1, 0.4),
    word("ano", 0.4, 0.7),
    word("pasa", 0.7, 1.1),
    word("el", 5.2, 5.5),
    word("ano", 5.5, 5.8),
    word("pasado", 5.8, 6.4),
    word("fuimos", 6.4, 7.2),
  ];
  const result = analyze({
    energies: [energy(db)],
    words,
    total: 8,
    floorShift: 0,
    fillerPhrases: ["eh"],
    llm: null,
  });
  assert.ok(result.segments.length > 0);
  assert.ok(Math.abs(result.segments[0]!.start) < 1e-6);
  assert.ok(Math.abs(result.segments[result.segments.length - 1]!.end - 8) < 1e-3);
  for (let i = 1; i < result.segments.length; i++) {
    assert.ok(Math.abs(result.segments[i]!.start - result.segments[i - 1]!.end) < 1e-3);
  }
  const finals = result.segments.filter((s) => s.kind === "toma_final");
  assert.ok(finals.every((s) => !isCut(s.kind)));
  assert.ok(result.segments.some((s) => s.kind === "toma_repetida" || s.kind === "silencio"));
});

test("sound fx stay at two per clock minute and ignore invented phrases", () => {
  const raw = JSON.stringify({
    sfx: [
      { frase: 0, tipo: "puerta", keywords: "wooden door creak, slow", prompt: "A slow wooden door creak, two seconds, no vocals" },
      { frase: 1, tipo: "sting", keywords: "mystery sting, low hit", prompt: "A short low mystery hit, one second, no vocals" },
      { frase: 2, tipo: "pasos", keywords: "footsteps gravel, close", prompt: "Two close footsteps on gravel, no vocals" },
      { frase: 9, tipo: "fuera", keywords: "nope", prompt: "nope" },
      { frase: 3, tipo: "ambiente", keywords: "night crickets, sparse", prompt: "Sparse night crickets fading in, four seconds, no vocals" },
    ],
  });
  const starts = [4, 18, 40, 75];
  const parsed = parseSfxJson(raw, starts, 90);
  assert.deepEqual(parsed.map((s) => s.phrase), [0, 1, 2, 3]);
  const capped = capSfx(parsed);
  assert.deepEqual(capped.map((s) => s.phrase), [0, 1, 3]);
  assert.equal(capped.filter((s) => s.at < 60).length, 2);
  assert.match(sfxTable(capped), /04\tpuerta/);
});
