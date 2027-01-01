/**
 * Jest is wired to the React Native preset. `testTimeout` is generous because
 * the first component render pulls in the whole react-native module graph.
 */
module.exports = {
  preset: '@react-native/jest-preset',
  testTimeout: 30000,
  testMatch: ['**/__tests__/**/*.test.(ts|tsx)'],
};
