const core = require('@actions/core');
const cache = require('@actions/cache');
const path = require('path');
const fs = require('fs');
const {
  parseActionsInput,
  resolveRefToSha,
  downloadActionsParallel,
  generateCacheKey,
  writeManifest,
  validateManifest,
} = require('./downloader');

/**
 * Main entry point for the GitHub Action.
 */
async function run() {
  try {
    // Parse inputs
    const actionsInput = core.getInput('actions', { required: true });
    const token = core.getInput('github-token', { required: false }) || process.env.GITHUB_TOKEN;
    const cacheKeyPrefix = core.getInput('cache-key-prefix', { required: false }) || 'echeckout-actions';
    const targetDirName = core.getInput('target-dir', { required: false }) || '.echeckout-actions';
    const parallel = parseInt(core.getInput('parallel', { required: false }) || '4', 10);
    const skipCache = (core.getInput('skip-cache', { required: false }) || 'false').toLowerCase() === 'true';
    const proxyUrl = (core.getInput('github-proxy-url', { required: false }) || '').trim();

    const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
    const targetDir = path.isAbsolute(targetDirName)
      ? targetDirName
      : path.join(workspace, targetDirName);

    // Parse action references
    const actions = parseActionsInput(actionsInput);
    if (actions.length === 0) {
      core.setFailed('No valid actions specified. Please provide at least one action in the format owner/repo@ref');
      return;
    }

    core.info(`Preparing to download ${actions.length} action(s):`);
    for (const action of actions) {
      core.info(`  - ${action.full}`);
    }
    if (proxyUrl) {
      core.info(`Using GitHub proxy: ${proxyUrl}`);
    }

    // Resolve refs to SHAs for stable cache keys
    core.startGroup('Resolving action references');
    for (const action of actions) {
      try {
        const sha = await resolveRefToSha(action.owner, action.repo, action.ref, token, proxyUrl);
        action.sha = sha;
        core.info(`  ${action.full} -> ${sha.substring(0, 12)}...`);
      } catch (e) {
        core.warning(`  Could not resolve ${action.full}: ${e.message}`);
        action.sha = action.ref;
      }
    }
    core.endGroup();

    // Generate cache key using resolved SHAs
    const cacheKey = await generateCacheKey(actions, cacheKeyPrefix);
    core.info(`Cache key: ${cacheKey}`);

    // Try to restore from cache
    let cacheHit = false;
    if (!skipCache) {
      core.startGroup('Checking cache');
      try {
        const restoredKey = await cache.restoreCache([targetDir], cacheKey, [
          `${cacheKeyPrefix}-`,
        ]);
        if (restoredKey) {
          core.info(`Cache restored with key: ${restoredKey}`);
          // Validate that the cache contains all required actions
          if (validateManifest(targetDir, actions)) {
            cacheHit = true;
            core.info('Cache hit! All actions are present.');
          } else {
            core.info('Cache restored but manifest validation failed. Will re-download missing actions.');
          }
        } else {
          core.info('Cache miss. Will download all actions.');
        }
      } catch (e) {
        core.info(`Cache restore failed or not available: ${e.message}`);
      }
      core.endGroup();
    } else {
      core.info('Cache skipped (skip-cache=true)');
    }

    // Download actions that are not already present
    let downloadedPaths = [];
    if (!cacheHit) {
      core.startGroup('Downloading actions');
      const startTime = Date.now();
      downloadedPaths = await downloadActionsParallel(actions, targetDir, token, parallel, proxyUrl);
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      core.info(`Download completed in ${elapsed}s`);
      core.endGroup();

      // Write manifest for future cache validation
      writeManifest(targetDir, actions);

      // Save to cache
      if (!skipCache) {
        core.startGroup('Saving to cache');
        try {
          await cache.saveCache([targetDir], cacheKey);
          core.info(`Cache saved with key: ${cacheKey}`);
        } catch (e) {
          // Cache save failures are not critical
          core.warning(`Failed to save cache: ${e.message}`);
        }
        core.endGroup();
      }
    }

    // Generate action mapping for output
    const actionMapping = {};
    for (const action of actions) {
      const actionPath = path.join(targetDir, action.owner, action.repo);
      actionMapping[action.full] = actionPath;
    }

    // Set outputs
    core.setOutput('cache-hit', cacheHit.toString());
    core.setOutput('actions-dir', targetDir);
    core.setOutput('downloaded-actions', Object.keys(actionMapping).join('\n'));

    // Set environment variables for use in subsequent steps
    // This allows other steps to find the local actions
    core.exportVariable('ECHECKOUT_ACTIONS_DIR', targetDir);

    // Write an actions mapping file that can be consumed by other steps
    const mappingPath = path.join(targetDir, '.actions-mapping.json');
    fs.writeFileSync(mappingPath, JSON.stringify(actionMapping, null, 2), 'utf-8');
    core.setOutput('actions-mapping', mappingPath);

    core.info('');
    core.info('=== Summary ===');
    core.info(`Actions directory: ${targetDir}`);
    core.info(`Cache hit: ${cacheHit}`);
    core.info(`Actions downloaded: ${actions.length}`);
    for (const action of actions) {
      const actionPath = path.join(targetDir, action.owner, action.repo);
      core.info(`  ${action.full} -> ${actionPath}`);
    }
    core.info('');
    core.info('To use these actions in your workflow, set:');
    core.info(`  ACTIONS_PATH_OVERRIDE: ${targetDir}`);

  } catch (error) {
    core.setFailed(`Action failed: ${error.message}`);
    core.debug(`Stack trace: ${error.stack}`);
  }
}

run();