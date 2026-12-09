// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface CollectorRuntimeRequirements {
  external_tools?: readonly { name: string; purpose: string; install_hint?: string | null }[] | null;
  local_paths?: {
    home_default_relative_to_user_home: string;
    paths: readonly { default_relative_to_home: string }[];
  } | null;
}

export function collectorSetupRequirements(requirements?: CollectorRuntimeRequirements | null) {
  const tools = requirements?.external_tools ?? [];
  const local = requirements?.local_paths;
  const paths = local?.paths.map((entry) =>
    `~/${local.home_default_relative_to_user_home}/${entry.default_relative_to_home}`) ?? [];
  return tools.length || paths.length ? { tools, paths } : null;
}
