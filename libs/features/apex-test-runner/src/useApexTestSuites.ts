import { getErrorMessage } from '@jetstream/shared/utils';
import type { ApexTestSuiteRecord, SalesforceOrgUi, TestSuiteMembershipRecord } from '@jetstream/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createTestSuite,
  deleteTestSuite,
  fetchTestSuiteMemberships,
  fetchTestSuites,
  renameTestSuite,
  updateTestSuiteMembership,
} from './apex-test-runner-data.utils';

export function useApexTestSuites(org: SalesforceOrgUi, apiVersion: string) {
  const isMounted = useRef(true);
  const currentFetchToken = useRef(0);
  const currentOrgId = useRef(org.uniqueId);
  currentOrgId.current = org.uniqueId;
  const [suites, setSuites] = useState<ApexTestSuiteRecord[]>([]);
  const [memberships, setMemberships] = useState<TestSuiteMembershipRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const loadSuites = useCallback(async () => {
    // A create/rename/delete that settles after an org switch refreshes through its own closure, for the
    // previous org — it must not claim the newest-request slot from the current org's load
    if (org.uniqueId !== currentOrgId.current) {
      return;
    }
    // This hook outlives an org switch (the page does not remount per org), so a slow response for the
    // previous org must not land on top of the current org's suites — only the newest request may write
    const fetchToken = ++currentFetchToken.current;
    const isCurrent = () => isMounted.current && fetchToken === currentFetchToken.current;
    try {
      setLoading(true);
      setErrorMessage(null);
      const [suiteRecords, membershipRecords] = await Promise.all([fetchTestSuites(org), fetchTestSuiteMemberships(org)]);
      if (isCurrent()) {
        setSuites(suiteRecords);
        setMemberships(membershipRecords);
        setLoading(false);
      }
    } catch (ex) {
      if (isCurrent()) {
        setErrorMessage(getErrorMessage(ex));
        setLoading(false);
      }
    }
  }, [org]);

  useEffect(() => {
    setSuites([]);
    setMemberships([]);
    loadSuites();
  }, [loadSuites]);

  const membershipsBySuiteId = useMemo(() => {
    const bySuiteId = new Map<string, TestSuiteMembershipRecord[]>();
    for (const membership of memberships) {
      const existing = bySuiteId.get(membership.ApexTestSuiteId);
      if (existing) {
        existing.push(membership);
      } else {
        bySuiteId.set(membership.ApexTestSuiteId, [membership]);
      }
    }
    return bySuiteId;
  }, [memberships]);

  const createSuite = useCallback(
    async (testSuiteName: string) => {
      const suiteId = await createTestSuite(org, testSuiteName);
      await loadSuites();
      return suiteId;
    },
    [org, loadSuites],
  );

  const renameSuite = useCallback(
    async (suiteId: string, testSuiteName: string) => {
      await renameTestSuite(org, suiteId, testSuiteName);
      await loadSuites();
    },
    [org, loadSuites],
  );

  const removeSuite = useCallback(
    async (suiteId: string) => {
      await deleteTestSuite(org, suiteId);
      await loadSuites();
    },
    [org, loadSuites],
  );

  /**
   * Applies the user's edits to a suite: the difference between the class ids they started from and the ones they chose.
   *
   * Memberships are refreshed while the user is editing, so classes that someone else added or removed in the meantime
   * must not be treated as part of this user's edits.
   */
  const saveSuiteMembership = useCallback(
    async (suiteId: string, initialClassIds: ReadonlySet<string>, classIds: ReadonlySet<string>) => {
      const currentMemberships = membershipsBySuiteId.get(suiteId) ?? [];
      const currentClassIds = new Set(currentMemberships.map(({ ApexClassId }) => ApexClassId));
      const addClassIds = Array.from(classIds).filter((classId) => !initialClassIds.has(classId) && !currentClassIds.has(classId));
      const removeMembershipIds = currentMemberships
        .filter(({ ApexClassId }) => initialClassIds.has(ApexClassId) && !classIds.has(ApexClassId))
        .map(({ Id }) => Id);
      try {
        await updateTestSuiteMembership(org, apiVersion, suiteId, { addClassIds, removeMembershipIds });
      } finally {
        // Refresh even on failure so a partially-applied diff is recomputed against real org state on retry
        await loadSuites();
      }
    },
    [org, apiVersion, membershipsBySuiteId, loadSuites],
  );

  return { suites, membershipsBySuiteId, loading, errorMessage, loadSuites, createSuite, renameSuite, removeSuite, saveSuiteMembership };
}
