import { describe, expect, it } from 'vitest';
import {
  COMPLAINT_MATCH_WINDOW_SEC,
  compareToGold,
  goldMetricsForVideo,
  matchComplaints,
  meetsGoldThresholds,
} from '../../../src/eval/gold.js';
import type { Remark } from '../../../src/schemas/videoDescription.js';
import { describeWith } from './helpers.js';

const remark = (aspect: Remark['aspect'], startSec: number): Remark => ({
  text: 't',
  aspect,
  severity: 3,
  startSec,
});

describe('matchComplaints', () => {
  it('matches the same aspect within 15s, inclusive', () => {
    expect(COMPLAINT_MATCH_WINDOW_SEC).toBe(15);
    expect(matchComplaints([remark('price', 10)], [remark('price', 25)])).toEqual([[0, 0]]);
    expect(matchComplaints([remark('price', 10)], [remark('price', 26)])).toEqual([]);
    expect(matchComplaints([remark('price', 30)], [remark('price', 15)])).toEqual([[0, 0]]);
  });

  it('requires the same aspect', () => {
    expect(matchComplaints([remark('price', 10)], [remark('value', 10)])).toEqual([]);
  });

  it('is one-to-one: one candidate cannot satisfy two gold complaints', () => {
    const gold = [remark('price', 10), remark('price', 12)];
    expect(matchComplaints(gold, [remark('price', 11)])).toHaveLength(1);
  });

  it('takes the smallest delta first, not the first in order', () => {
    // g0-c0 Δ10, g0-c1 Δ15, g1-c0 Δ10, g1-c1 Δ5: g1-c1 first, then g0-c0.
    const gold = [remark('price', 10), remark('price', 30)];
    const candidate = [remark('price', 20), remark('price', 25)];
    expect(matchComplaints(gold, candidate)).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it('breaks ties by lower gold index, then lower candidate index', () => {
    // g0 and g1 are both 7 away from the only candidate: g0 wins.
    expect(
      matchComplaints([remark('price', 0), remark('price', 14)], [remark('price', 7)]),
    ).toEqual([[0, 0]]);
    // Both candidates are 5 away from the only gold complaint: c0 wins.
    expect(
      matchComplaints([remark('price', 10)], [remark('price', 5), remark('price', 15)]),
    ).toEqual([[0, 0]]);
  });
});

describe('goldMetricsForVideo', () => {
  const gold = describeWith(
    [
      ['price', 'negative'],
      ['battery', 'positive'],
      ['sound', 'mixed'],
      ['design', 'positive'],
    ],
    [
      ['price', 10],
      ['sound', 50],
    ],
  );

  it('counts a missing aspect and a different polarity as wrong', () => {
    // price ok, battery wrong polarity, sound missing, design ok; camera is extra.
    const candidate = describeWith(
      [
        ['price', 'negative'],
        ['battery', 'negative'],
        ['design', 'positive'],
        ['camera', 'positive'],
      ],
      [['price', 20]],
    );
    const m = goldMetricsForVideo({ videoKey: 'v', gold, candidate });
    expect(m.aspectTotal).toBe(4);
    expect(m.aspectCorrect).toBe(2);
    expect(m.aspectPolarityAccuracy).toBe(0.5);
    // 3 of the 4 candidate aspects exist in gold.
    expect(m.candidateAspects).toBe(4);
    expect(m.candidateAspectsInGold).toBe(3);
    expect(m.aspectPrecision).toBe(0.75);
    // price@10 vs price@20 matches; sound@50 is missed.
    expect(m.complaintTotal).toBe(2);
    expect(m.complaintMatched).toBe(1);
    expect(m.complaintRecall).toBe(0.5);
    expect(m.unmatchedComplaints).toEqual([
      { videoKey: 'v', aspect: 'sound', startSec: 50, text: 'Complaint about sound.' },
    ]);
  });

  it('scores a missing candidate as all wrong and all missed', () => {
    const m = goldMetricsForVideo({ videoKey: 'v', gold, candidate: null });
    expect(m.aspectPolarityAccuracy).toBe(0);
    expect(m.complaintRecall).toBe(0);
    expect(m.aspectPrecision).toBeNull();
    expect(m.unmatchedComplaints).toHaveLength(2);
  });

  it('returns null ratios when the denominator is zero', () => {
    const empty = describeWith([['price', 'positive']], []);
    const m = goldMetricsForVideo({ videoKey: 'v', gold: empty, candidate: empty });
    expect(m.complaintRecall).toBeNull();
    expect(m.aspectPolarityAccuracy).toBe(1);
  });

  it('reads a repeated candidate aspect at its first entry', () => {
    const g = describeWith([['price', 'negative']], []);
    const dup = describeWith(
      [
        ['price', 'positive'],
        ['price', 'negative'],
      ],
      [],
    );
    expect(goldMetricsForVideo({ videoKey: 'v', gold: g, candidate: dup }).aspectCorrect).toBe(0);
  });
});

describe('compareToGold', () => {
  // v1: 2 aspects, 2 right; 3 complaints, 3 matched.
  const g1 = describeWith(
    [
      ['price', 'negative'],
      ['battery', 'positive'],
    ],
    [
      ['price', 10],
      ['price', 60],
      ['price', 100],
    ],
  );
  // v2: 4 aspects, 1 right; 1 complaint, 0 matched.
  const g2 = describeWith(
    [
      ['price', 'negative'],
      ['sound', 'positive'],
      ['design', 'positive'],
      ['camera', 'positive'],
    ],
    [['price', 10]],
  );
  const c2 = describeWith(
    [
      ['price', 'negative'],
      ['sound', 'negative'],
      ['design', 'negative'],
      ['camera', 'negative'],
    ],
    [['price', 80]],
  );

  it('micro-averages over every gold item, not over videos', () => {
    const m = compareToGold([
      { videoKey: 'a', gold: g1, candidate: g1 },
      { videoKey: 'b', gold: g2, candidate: c2 },
    ]);
    // micro 3/6; a macro average would give (1 + 0.25) / 2 = 0.625.
    expect(m.aspectPolarityAccuracy).toBe(0.5);
    // micro 3/4; macro would give (1 + 0) / 2.
    expect(m.complaintRecall).toBe(0.75);
    // candidate aspects: all 6 are in gold.
    expect(m.aspectPrecision).toBe(1);
    expect(m.perVideo.map((v) => v.videoKey)).toEqual(['a', 'b']);
    expect(m.unmatchedComplaints).toEqual([
      { videoKey: 'b', aspect: 'price', startSec: 10, text: 'Complaint about price.' },
    ]);
  });

  it('returns null metrics for no pairs', () => {
    const m = compareToGold([]);
    expect(m.aspectPolarityAccuracy).toBeNull();
    expect(m.complaintRecall).toBeNull();
    expect(meetsGoldThresholds(m)).toBe(false);
  });

  it('rejects a duplicate videoKey', () => {
    expect(() =>
      compareToGold([
        { videoKey: 'a', gold: g1, candidate: g1 },
        { videoKey: 'a', gold: g2, candidate: g2 },
      ]),
    ).toThrow('duplicate videoKey');
  });
});

describe('meetsGoldThresholds', () => {
  const base = { aspectPrecision: null, perVideo: [], unmatchedComplaints: [] };
  it('passes exactly at 0.85 and 0.80', () => {
    expect(
      meetsGoldThresholds({ ...base, aspectPolarityAccuracy: 0.85, complaintRecall: 0.8 }),
    ).toBe(true);
  });
  it('fails when either is below', () => {
    expect(
      meetsGoldThresholds({ ...base, aspectPolarityAccuracy: 0.84, complaintRecall: 0.9 }),
    ).toBe(false);
    expect(
      meetsGoldThresholds({ ...base, aspectPolarityAccuracy: 0.9, complaintRecall: 0.79 }),
    ).toBe(false);
  });
});
