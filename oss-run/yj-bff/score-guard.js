'use strict';

/**
 * 学生答案上传接口的防篡改白名单校验。
 *
 * 客户端可以提交题目作答、题目编号、错题记录定位信息和答题行为事件；
 * 但绝不允许把本地计算的分数、通过结论、评分细节或完整报告一并提交。
 * 服务端只认自己的 engine / ai-grader 结果，发现这些字段直接拒绝请求。
 */
const CLIENT_SCORE_FIELDS = new Set([
  'score',
  'scores',
  'totalScore',
  'objectiveScore',
  'essayScore',
  'awarded',
  'fullScore',
  'scorePercent',
  'passed',
  'dualPass',
  'totalPassed',
  'passLine',
  'failReason',
  'failType',
  'level',
  'report',
  'details',
  'results',
  'result',
  'grade',
  'graded',
  'grading',
  'status',
  'correct',
  'ai',
  'aiGrading',
  'review',
  'reviews',
  'needReview',
  'points',
  'hit',
  'miss',
  'confidence'
]);

function findClientScoreFields(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  return Object.keys(body).filter((key) => CLIENT_SCORE_FIELDS.has(key));
}

module.exports = { CLIENT_SCORE_FIELDS, findClientScoreFields };
