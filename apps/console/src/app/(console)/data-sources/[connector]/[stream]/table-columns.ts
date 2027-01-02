// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export function declaredTableColumns(
  schema: unknown,
  capabilities: readonly { name: string; granted?: boolean }[],
  previewFields: readonly string[] = [],
): string[] {
  const properties = schema && typeof schema === "object"
    ? (schema as { properties?: unknown }).properties
    : undefined;
  const schemaFields = properties && typeof properties === "object" && !Array.isArray(properties)
    ? Object.keys(properties)
    : [];
  const unavailable = new Set(capabilities.filter((field) => field.granted === false).map((field) => field.name));
  return [...new Set([...schemaFields, ...capabilities.map((field) => field.name), ...previewFields])]
    .filter((field) => !unavailable.has(field));
}

export function defaultDeclaredTableColumns(
  declared: readonly string[],
  previewFields: readonly string[] = [],
): string[] {
  const eligible = declared.filter((column) => column !== "id");
  const preview = eligible.filter((column) => previewFields.includes(column));
  return preview.length > 0 ? preview : eligible.slice(0, 6);
}
