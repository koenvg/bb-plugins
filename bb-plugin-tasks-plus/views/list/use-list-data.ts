import { useCallback, useMemo, useRef, useState } from "react";
import type { Label, Task, TaskStatus } from "../../shared/contract.js";
import type { TaskSort } from "../../shared/pagination.js";
import { useProjects } from "../../shell/data.js";
import { useDetailToasts } from "../detail/toast.js";
import { useBlockedWorkConfirm } from "../dependencies.js";
import { useLabels, useListTasks } from "./data.js";
import { hasActiveFilters } from "./filter-bar.js";
import type { ListFilterState } from "./filter-bar.js";
import { listPreferenceScope, loadListPreference, storeListPreference } from "./list-preference.js";
import type { ListPreference } from "./list-preference.js";
import { listScrollScopeKey } from "./scroll-restoration.js";
import { buildListTree, groupListTree, labelFilterOptions, selectedLabelIds } from "./lib.js";
import { editedTasks, matchesFilters } from "./optimistic.js";
import { useListTaskEdits } from "./use-task-edits.js";
import { useExpandedTasks } from "./expanded-tasks.js";
import type { EditFn } from "./property-menus.js";

interface ListDataOptions {
  projectId: string | null;
  activeOnly: boolean;
  scopeUnavailable: boolean;
  onRequestContextChange: (commit: () => void) => void;
}

const useScopedListPreference = function useScopedListPreference(
  projectId: string | null,
  activeOnly: boolean,
  onRequestContextChange: ListDataOptions["onRequestContextChange"],
) {
  const preferenceScope = listPreferenceScope(projectId, activeOnly);
  const [scopedPreference, setScopedPreference] = useState(() => ({
    scope: preferenceScope,
    value: loadListPreference(preferenceScope),
  }));
  if (scopedPreference.scope !== preferenceScope) {
    setScopedPreference({ scope: preferenceScope, value: loadListPreference(preferenceScope) });
  }
  const preference = scopedPreference.value;
  const updatePreference = (change: (current: ListPreference) => ListPreference) => {
    setScopedPreference((current) => {
      if (current.scope !== preferenceScope) {
        return current;
      }
      const value = change(current.value);
      storeListPreference(current.scope, value);
      return { scope: current.scope, value };
    });
  };
  const { filters } = preference;
  const { sort } = preference;
  const setFilters = (next: ListFilterState) => {
    onRequestContextChange(() => {
      updatePreference((current) => ({ ...current, filters: next }));
    });
  };
  const setSort = (next: TaskSort) => {
    onRequestContextChange(() => {
      updatePreference((current) => ({ ...current, sort: next }));
    });
  };
  const sectionFocus = useRef<{ scope: string; status: TaskStatus } | null>(null);
  const sectionFocusRequest = useMemo(
    () => ({
      clear: () => {
        sectionFocus.current = null;
      },
      read: () => sectionFocus.current,
    }),
    [],
  );
  const toggleSection = (status: TaskStatus, collapsed: boolean) => {
    onRequestContextChange(() => {
      if (collapsed) {
        sectionFocus.current = { scope: preferenceScope, status };
      }
      updatePreference((current) => ({
        ...current,
        collapsedStatuses: collapsed
          ? [...new Set([...current.collapsedStatuses, status])]
          : current.collapsedStatuses.filter((value) => value !== status),
      }));
    });
  };
  return {
    filters,
    preference,
    preferenceScope,
    sectionFocusRequest,
    setFilters,
    setSort,
    sort,
    toggleSection,
  };
};

const useSettledListScope = function useSettledListScope(
  projectId: string | null,
  activeOnly: boolean,
  filters: ListFilterState,
  sort: TaskSort,
  loading: boolean,
) {
  const scopeKey = listScrollScopeKey({ activeOnly, filters, projectId, sort });
  const routeScope = JSON.stringify([projectId, activeOnly]);
  const [settled, setSettled] = useState({ routeScope, scopeKey });
  const routeScopeChanged = settled.routeScope !== routeScope;
  const scopeSettled = !routeScopeChanged && settled.scopeKey === scopeKey;
  if (!loading && !scopeSettled) {
    setSettled({ routeScope, scopeKey });
  }
  return { routeScopeChanged, scopeKey, scopeSettled };
};

const listQueries = function listQueries(
  tasks: ReturnType<typeof useListTasks>["matches"],
  scope: ReturnType<typeof useListTasks>["scope"],
  needsScope: boolean,
) {
  return {
    data: needsScope ? (scope.data ?? undefined) : tasks.data,
    error: tasks.error ?? (needsScope ? scope.error : null),
    loading: tasks.isLoading || (needsScope && scope.isLoading),
  };
};

const querySettled = function querySettled(query: {
  isLoading: boolean;
  error: unknown;
  data: unknown;
}) {
  return !query.isLoading && query.error === null && query.data !== undefined;
};

const labelInventoryReady = function labelInventoryReady(
  labelNames: readonly string[],
  projectId: string | null,
  projects: ReturnType<typeof useProjects>,
  labels: ReturnType<typeof useLabels>,
) {
  return (
    labelNames.length === 0 ||
    ((projectId !== null || querySettled(projects)) && querySettled(labels))
  );
};

const mergeTasks = function mergeTasks(
  matches: readonly Task[] | undefined,
  scope: readonly Task[] | undefined,
): readonly Task[] | undefined {
  if (matches === undefined || scope === undefined) {
    return matches;
  }
  if (matches === scope) {
    return matches;
  }
  const byId = new Map(scope.map((task) => [task.id, task]));
  for (const task of matches) {
    byId.set(task.id, task);
  }
  return [...byId.values()];
};

/** Assemble the candidate tree and its query/write readiness, not accepted selection.
 * Preserve unchanged row input identities across selection-only renders. */
export const useListData = function useListData({
  projectId,
  activeOnly,
  scopeUnavailable,
  onRequestContextChange,
}: ListDataOptions) {
  const projects = useProjects();
  const { toasts, push, dismiss } = useDetailToasts();
  const {
    preferenceScope,
    preference,
    filters,
    sort,
    setFilters,
    setSort,
    toggleSection,
    sectionFocusRequest,
  } = useScopedListPreference(projectId, activeOnly, onRequestContextChange);

  const labelProjectIds = useMemo(
    () => (projectId === null ? (projects.data ?? []).map((project) => project.id) : [projectId]),
    [projectId, projects.data],
  );
  const labels = useLabels(labelProjectIds);
  const labelOptions = useMemo(() => labelFilterOptions(labels.data ?? []), [labels.data]);
  const labelIds = useMemo((): readonly string[] | null => {
    if (filters.labelNames.length === 0) {
      return null;
    }
    if (labels.data === undefined) {
      return null;
    }
    return selectedLabelIds(labelOptions, filters.labelNames);
  }, [filters.labelNames, labelOptions, labels.data]);

  const {
    matches: tasksQuery,
    scope: scopeQuery,
    needsScope,
  } = useListTasks(projectId, activeOnly, {
    dependency: filters.dependency,
    labelIds,
    priorities: filters.priorities,
    statuses: filters.statuses,
  });
  const {
    data: scopeTasks,
    loading: tasksLoading,
    error: loadError,
  } = listQueries(tasksQuery, scopeQuery, needsScope);
  const serverTasks = useMemo(
    () => mergeTasks(tasksQuery.data, scopeTasks),
    [tasksQuery.data, scopeTasks],
  );
  const { edit: editTask, entries, pending } = useListTaskEdits(serverTasks, push);
  const { confirmBlockedWork, blockedWorkDialog } = useBlockedWorkConfirm();
  const edit = useCallback<EditFn>(
    (task, patch) => {
      if (patch.status !== "in_progress" || task.status === "in_progress") {
        onRequestContextChange(() => editTask(task, patch));
        return;
      }
      void confirmBlockedWork(task).then((confirmed) => {
        if (confirmed) {
          onRequestContextChange(() => editTask(task, patch));
        }
        return null;
      });
    },
    [onRequestContextChange, editTask, confirmBlockedWork],
  );

  const labelsByProject = useMemo(() => {
    const map = new Map<string, Label[]>();
    for (const label of labels.data ?? []) {
      const bucket = map.get(label.projectId);
      if (bucket) {
        bucket.push(label);
      } else {
        map.set(label.projectId, [label]);
      }
    }
    return map;
  }, [labels.data]);
  const projectsById = useMemo(
    () => new Map((projects.data ?? []).map((project) => [project.id, project])),
    [projects.data],
  );

  const displayTasks = useMemo(() => {
    if (tasksQuery.data === undefined) {
      return;
    }
    return editedTasks(tasksQuery.data, entries).filter((task) =>
      matchesFilters(task, filters.statuses, filters.priorities, labelIds ?? []),
    );
  }, [tasksQuery.data, entries, filters.statuses, filters.priorities, labelIds]);
  const displayScope = useMemo(
    () => (scopeTasks === undefined ? undefined : editedTasks(scopeTasks, entries)),
    [scopeTasks, entries],
  );

  const showProject = projectId === null;
  const filtered = hasActiveFilters(filters);
  const treeFiltered = filtered || activeOnly;

  const tree = useMemo(
    () =>
      displayTasks === undefined || displayScope === undefined
        ? undefined
        : buildListTree(displayTasks, displayScope, treeFiltered),
    [displayTasks, displayScope, treeFiltered],
  );
  const groups = useMemo(() => groupListTree(tree ?? [], sort), [tree, sort]);
  const knownParentIds = useMemo(() => new Set((tree ?? []).map((entry) => entry.task.id)), [tree]);
  const { isExpanded, toggle: toggleExpanded } = useExpandedTasks(
    preferenceScope,
    treeFiltered ? JSON.stringify(filters) : null,
    knownParentIds,
  );

  const { scopeKey, routeScopeChanged, scopeSettled } = useSettledListScope(
    projectId,
    activeOnly,
    filters,
    sort,
    tasksQuery.isLoading,
  );

  // All/Active label names cannot prove absence until the project inventory
  // and the label and task results for that inventory have all succeeded.
  const inventoryReady = labelInventoryReady(filters.labelNames, projectId, projects, labels);
  const orderSettled =
    !scopeUnavailable &&
    tree !== undefined &&
    scopeSettled &&
    !tasksLoading &&
    loadError === null &&
    inventoryReady &&
    pending.size === 0;
  const candidate = useMemo(
    () => ({
      count: displayTasks?.length,
      groups: groups.map((group) => ({
        ...group,
        collapsed: preference.collapsedStatuses.includes(group.status),
        entries: group.entries.map((entry) => ({
          ...entry,
          expanded: isExpanded(entry),
        })),
      })),
    }),
    [groups, isExpanded, displayTasks?.length, preference.collapsedStatuses],
  );

  return {
    blockedWorkDialog,
    candidate,
    dismiss,
    edit,
    filtered,
    filters,
    labelOptions,
    labelsByProject,
    loadError: routeScopeChanged ? null : loadError,
    loading: routeScopeChanged || tasksQuery.data === undefined || tree === undefined,
    orderSettled,
    pending,
    preferenceScope,
    projectsById,
    scopeKey,
    sectionFocusRequest,
    setFilters,
    setSort,
    showProject,
    sort,
    toasts,
    toggleExpanded,
    toggleSection,
    treeReady: tree !== undefined,
  };
};

export type ListData = ReturnType<typeof useListData>;
