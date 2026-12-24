import type { ApexTestSuiteRecord, TestSuiteMembershipRecord } from '@jetstream/types';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TestClassListItem } from '../../apex-test-runner-types';
import type { useApexTestSuites } from '../../useApexTestSuites';
import TestSuiteManagerModal from '../TestSuiteManagerModal';

type SuitesState = ReturnType<typeof useApexTestSuites>;

const SUITE_ID = 'suite-1';
const suites = [{ Id: SUITE_ID, TestSuiteName: 'Suite' } as ApexTestSuiteRecord];
const testClasses = ['Alpha', 'Bravo', 'Charlie'].map((name) => ({ classId: name, name, methods: [] }) as unknown as TestClassListItem);
const saveSuiteMembership = vi.fn();

function getModal(classIds: string[]) {
  const memberships = classIds.map(
    (classId) => ({ Id: `membership-${classId}`, ApexTestSuiteId: SUITE_ID, ApexClassId: classId }) as TestSuiteMembershipRecord,
  );
  const suitesState = {
    suites,
    membershipsBySuiteId: new Map([[SUITE_ID, memberships]]),
    loading: false,
    errorMessage: null,
    saveSuiteMembership,
  } as unknown as SuitesState;
  return <TestSuiteManagerModal suitesState={suitesState} testClasses={testClasses} onClose={vi.fn()} />;
}

function getCheckedClasses() {
  return testClasses.map(({ name }) => name).filter((name) => screen.getByRole<HTMLInputElement>('checkbox', { name }).checked);
}

describe('TestSuiteManagerModal', () => {
  it('shows changes made by others when the suite is reloaded and keeps unsaved edits', () => {
    const { rerender } = render(getModal(['Alpha']));
    expect(getCheckedClasses()).toEqual(['Alpha']);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Bravo' }));
    rerender(getModal(['Alpha', 'Charlie']));
    expect(getCheckedClasses()).toEqual(['Alpha', 'Bravo', 'Charlie']);

    // a class added by someone else can be removed, because the edit is compared with the reloaded memberships
    fireEvent.click(screen.getByRole('checkbox', { name: 'Charlie' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Suite Classes' }));
    expect(saveSuiteMembership).toHaveBeenCalledWith(SUITE_ID, new Set(['Alpha', 'Charlie']), new Set(['Alpha', 'Bravo']));
  });
});
