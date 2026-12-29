/**
 * Test-only entry point: the simulated Salesforce org of the unit tests, for tests outside this library.
 *
 * Kept out of the main entry point so that it never becomes part of an app.
 */
export { FakeOrg, fakeDescribe, fakeOrgInfo } from './lib/__tests__/fake-org';
