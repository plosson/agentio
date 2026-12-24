import type { Command } from 'commander';
import type { ServiceName } from '../types/config';
import { listProfileRefs, resolveProfile, type ProfileRef } from '../config/config-manager';
import { handleError, CliError, multipleProfilesError } from '../utils/errors';
import { descriptionSuffix, removeProfileForService, renameProfileForService } from '../utils/profile-commands';
import { reauthProfile } from './reauth';
import { getPluginRegistry } from '../plugins/registry';
import { addProfileFromPlugin } from '../plugins/profile-host';
import { createSetupContext } from '../plugins/host-context';
import type { PluginRegistry } from '../plugins/plugin-registry';
import { isLegacyServicePlugin } from '../plugins/types';

export type ProfileSummary = ProfileRef;

export function formatProfileList(summaries: ProfileSummary[]): string {
  if (summaries.length === 0) {
    return 'No profiles configured.\nAdd one with: agentio profile add <service>';
  }
  const byService = new Map<ServiceName, ProfileSummary[]>();
  for (const s of summaries) {
    const arr = byService.get(s.service) ?? [];
    arr.push(s);
    byService.set(s.service, arr);
  }
  const lines: string[] = [];
  for (const [svc, profiles] of byService) {
    lines.push(`${svc}:`);
    for (const p of [...profiles].sort((a, b) => a.name.localeCompare(b.name))) {
      const ro = p.readOnly ? ' [read-only]' : '';
      lines.push(`  ${p.name}${ro}${descriptionSuffix(p.description)}`);
    }
  }
  return lines.join('\n');
}

export function registerProfileCommands(program: Command, registry: PluginRegistry = getPluginRegistry()): void {
  /** A plugin with a session keeps its profiles in the daemon: added by pairing, renamed and removed like any other. */
  const hasSession = (service: string) => {
    const plugin = registry.find(service);
    return !!plugin && isLegacyServicePlugin(plugin) && !!plugin.session;
  };
  const hasProfiles = (service: string) => !!registry.find(service)?.profile || hasSession(service);
  const knownServices = registry.plugins.filter((plugin) => hasProfiles(plugin.id)).map((plugin) => plugin.id);
  const unknownService = (service: string) =>
    new CliError('INVALID_PARAMS', `Unknown service: "${service}"`, `Known services: ${knownServices.join(', ')}`);
  function assertKnownService(service: string): asserts service is ServiceName {
    if (!hasProfiles(service)) throw unknownService(service);
  }
  /** A known service, or one this build no longer has whose profiles the vault still holds, so they can be listed and removed. */
  async function assertListedService(service: string): Promise<void> {
    if (hasProfiles(service)) return;
    if (!(await listProfileRefs()).some((ref) => ref.service === service)) throw unknownService(service);
  }

  const profile = program
    .command('profile')
    .description('Manage profiles across services');

  profile
    .command('list')
    .argument('[service]', 'Limit to one service (e.g. gmail, slack)')
    .description('List configured profiles')
    .action(async (service?: string) => {
      try {
        if (service) await assertListedService(service);
        const refs = await listProfileRefs();
        console.log(formatProfileList(service ? refs.filter((r) => r.service === service) : refs));
      } catch (e) {
        handleError(e);
      }
    });

  profile
    .command('add')
    .argument('<service>', `Service name (${knownServices.join(', ')})`)
    .description('Add a profile for a service')
    .option('--profile <name>', 'Profile name')
    .option('--read-only', 'Create as read-only profile (blocks write operations)')
    .option('--description <text>', 'What the profile is for, shown in profile lists so an agent can pick the right one')
    .option('--no-browser', 'Print the sign-in URL and paste the redirect back, without opening a browser (services that sign in through a browser)')
    .action(async (service: string, opts: { profile?: string; readOnly?: boolean; description?: string; browser?: boolean }) => {
      try {
        assertKnownService(service);
        if (hasSession(service)) {
          throw new CliError('INVALID_PARAMS', `${service} profiles are added by pairing`, `Run: agentio ${service} profile add`);
        }
        const plugin = registry.find(service);
        if (!plugin?.profile) throw new Error(`No profile setup registered for ${service}`);
        await addProfileFromPlugin(plugin, { ...opts, noBrowser: opts.browser === false });
      } catch (e) {
        handleError(e);
      }
    });

  profile
    .command('rename')
    .argument('<service>', `Service name (${knownServices.join(', ')})`)
    .argument('<name>', 'Current profile name')
    .argument('<new-name>', 'New profile name')
    .description('Rename a profile, keeping its credentials and key access')
    .action(async (service: string, name: string, newName: string) => {
      try {
        assertKnownService(service);
        await renameProfileForService(service as ServiceName, name, newName);
      } catch (e) {
        handleError(e);
      }
    });

  profile
    .command('remove')
    .argument('<service>', `Service name (${knownServices.join(', ')})`)
    .argument('<name>', 'Profile name to remove')
    .description('Remove a profile')
    .action(async (service: string, name: string) => {
      try {
        await assertListedService(service);
        await removeProfileForService(service, name);
      } catch (e) {
        handleError(e);
      }
    });

  profile
    .command('reauth')
    .argument('<service>', `Service name (${knownServices.join(', ')})`)
    .argument('[name]', 'Profile name (auto-resolves if exactly one exists)')
    .description('Re-authenticate an expired or invalid profile')
    .option('--no-browser', 'Print the sign-in URL and paste the redirect back, without opening a browser')
    .action(async (service: string, name: string | undefined, options: { browser?: boolean }) => {
      try {
        assertKnownService(service);
        const resolved = await resolveProfile(service, name);
        if (resolved.profile === null) {
          if (resolved.error === 'none') {
            throw new CliError(
              'PROFILE_NOT_FOUND',
              name ? `Profile "${name}" not found for ${service}` : `No profiles configured for ${service}`,
              `Add one with: agentio profile add ${service}`
            );
          } else {
            throw multipleProfilesError(service, resolved.names);
          }
        }
        await reauthProfile(service, resolved.profile, createSetupContext({ noBrowser: options.browser === false }));
      } catch (e) {
        handleError(e);
      }
    });
}
