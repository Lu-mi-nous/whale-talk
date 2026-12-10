// R4.7-final：控制台读模型装配（从 facets.js 拆出）。
import { createSlangReadModel } from '../read-model/slang.js';
import { createConfigReadModel } from '../read-model/config.js';
import { createForwardReadModel } from '../read-model/forward.js';
import { createOverviewReadModel } from '../read-model/overview.js';
import { createMediaReadModels } from './read-models-media.js';
import { createCoreReadModels } from './read-models-core.js';
import { createRuntimeReadModels } from './read-models-runtime.js';

export function createReadModels(services = {}, { buildSessionUsageRows, now, helpers = {} } = {}) {
  const config = services.config || {};
  const sessions = services.sessions || {};
  const context = services.context || {};
  const messaging = services.messaging || {};
  const media = services.media || {};
  const social = services.social || {};
  const operations = services.operations || {};

  return {
    ...createCoreReadModels({ services, buildSessionUsageRows, now, helpers }),
    ...createMediaReadModels({ services }),
    ...createRuntimeReadModels({ services, buildSessionUsageRows, helpers }),
    slang: createSlangReadModel({ live: operations.live, cfg: config.cfg }),
    config: createConfigReadModel({
      CREDENTIAL_ITEMS: config.CREDENTIAL_ITEMS,
      ROOT: config.ROOT,
      STATE_DIR: config.STATE_DIR,
      cfg: config.cfg,
      now,
      live: operations.live,
      socialV2: sessions.socialV2,
      loadTokenUsage: context.loadTokenUsage,
      contextDisplayName: context.contextDisplayName,
      maskValue: config.maskValue,
      path: config.path,
      readJsonSafe: config.readJsonSafe
    }),
    forward: createForwardReadModel({
      bot: messaging.bot,
      cfg: config.cfg,
      live: operations.live,
      fetchMediaData: media.fetchMediaData,
      formatForwardResponse: messaging.formatForwardResponse,
      getSocialV2State: social.getSocialV2State,
      log: config.log,
      modeAllowed: social.modeAllowed,
      seenForwardIds: sessions.seenForwardIds
    }),
    overview: createOverviewReadModel({
      root: config.ROOT,
      cfg: config.cfg,
      pluginHost: services.plugins?.pluginHost,
      TOOL_FLAGS: config.TOOL_FLAGS,
      groupedToolFlags: services.plugins?.groupedToolFlags,
      toolNamesOf: services.plugins?.toolNamesOf
    })
  };
}
