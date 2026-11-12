import { UsageRefusedError } from './contract.ts';
import type { AxisSpec, DagFileV4 } from './schema.ts';

/** Storage ownership is independent of the current axis selector. Registered
 * historical paths reserve their namespace even after an axis ID is reused. */
export function registeredStorageNamespacesV4(axis: AxisSpec): Set<string> {
  const namespaces = new Set<string>();
  if (axis.storage_namespace !== undefined) namespaces.add(axis.storage_namespace);
  for (const result of axis.results ?? []) {
    for (const revision of result.revisions) {
      const parts = revision.path.split('/');
      if (parts[0] === 'publications' && parts[1]) namespaces.add(parts[1]);
    }
  }
  for (const registry of axis.reviews ?? []) {
    for (const review of registry.reviews) {
      const parts = review.path.split('/');
      if (parts[0] === 'reviews' && parts[1]) namespaces.add(parts[1]);
    }
  }
  return namespaces;
}

function registeredOwner(dag: DagFileV4, namespace: string): AxisSpec | undefined {
  let owner: AxisSpec | undefined;
  for (const axis of dag.axes) {
    if (!registeredStorageNamespacesV4(axis).has(namespace)) continue;
    if (owner !== undefined && owner !== axis) {
      throw new UsageRefusedError(`storage namespace '${namespace}' is registered by both '${owner.id}' and '${axis.id}'`);
    }
    owner = axis;
  }
  return owner;
}

/** Resolve a namespace for new artifacts without moving any historical bytes.
 * Callers freeze the result in storage_namespace when committing a move or a
 * first artifact, so later identity/path changes cannot reassign its orphans. */
export function axisStorageNamespaceV4(dag: DagFileV4, axis: AxisSpec): string {
  const recorded = registeredStorageNamespacesV4(axis);
  if (axis.storage_namespace !== undefined) return axis.storage_namespace;
  if (recorded.size > 0) return recorded.values().next().value!;
  const owner = registeredOwner(dag, axis.id);
  if (owner === undefined || owner === axis) return axis.id;
  const base = axis.path === '.' ? `axis-${axis.id}` : axis.path.split('/').pop()!;
  let namespace = base;
  let suffix = 2;
  while (registeredOwner(dag, namespace) !== undefined
    || dag.axes.some((other) => other !== axis && other.id === namespace)) {
    namespace = `${base}-${suffix++}`;
  }
  return namespace;
}

/** Registered paths and explicit reservations take precedence over current IDs. */
export function storageNamespaceOwnerV4(dag: DagFileV4, namespace: string): AxisSpec | undefined {
  return registeredOwner(dag, namespace)
    ?? dag.axes.find((axis) => axisStorageNamespaceV4(dag, axis) === namespace);
}
