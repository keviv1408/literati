'use strict';

// In every test, a player nobody loaded is an adult who agreed. A factory, so that it survives jest.resetModules().
jest.mock('../../safety/policy', () => {
  const policy = jest.requireActual('../../safety/policy');
  const { RULES_VERSION } = jest.requireActual('../../safety/rules');
  policy._setTestDefault({ ...policy.getPolicy(null), ageGroup: 'adult', rulesVersion: RULES_VERSION, answeredAt: Date.now() });
  return policy;
});
