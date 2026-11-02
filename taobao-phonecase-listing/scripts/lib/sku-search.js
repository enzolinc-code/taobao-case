'use strict';

function normalizeLabel(value) {
  return String(value || '')
    .replace(/^SKU[_-]?\d+[_-]?/i, '')
    .replace(/[^\p{Script=Han}A-Za-z0-9]/gu, '');
}

function labelScore(rowText, label) {
  const row = normalizeLabel(rowText);
  const target = normalizeLabel(label);
  if (!row || !target) return 0;

  let score = 0;
  for (const char of new Set(target)) {
    if (row.includes(char)) score += 1;
  }
  for (let index = 0; index < target.length - 1; index += 1) {
    if (row.includes(target.slice(index, index + 2))) score += 3;
  }

  if (row.includes('磁吸') && !target.includes('磁吸')) score -= 20;
  if (!row.includes('磁吸') && target.includes('磁吸')) score -= 20;
  if (row.includes('全包') && !target.includes('全包')) score -= 2;
  if (row.includes('软壳') && !target.includes('软壳') && !target.includes('全包')) score -= 2;
  return score;
}

function inferColorIndexes(rowTexts, baseNames) {
  const genericNames = baseNames.every((name) => /^SKU\d+$/i.test(name));
  return rowTexts.map((text, index) => {
    if (genericNames) return index % baseNames.length;
    const scores = baseNames.map((name) => labelScore(text, name));
    const best = Math.max(...scores);
    if (best <= 0) return index % baseNames.length;
    const winners = scores
      .map((score, colorIndex) => ({ score, colorIndex }))
      .filter((item) => item.score === best);
    return winners.length === 1 ? winners[0].colorIndex : index % baseNames.length;
  });
}

module.exports = {
  inferColorIndexes,
  labelScore,
  normalizeLabel,
};
