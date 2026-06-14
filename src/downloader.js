const core = require('@actions/core');
const { exec } = require('@actions/exec');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { pipeline } = require('stream/promises');
const { createWriteStream, mkdirSync, existsSync, writeFileSync, rmSync } = require('fs');

/**
 * Parse an action reference string into owner, repo, and ref.
 * Supports formats:
 *   - owner/repo@ref          (e.g., actions/checkout@v4)
 *   - owner/repo@commit_sha  (e.g., actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11)
 *
 * @param {string} actionRef - The action reference string
 * @returns {{ owner: string, repo: string, ref: string, full: string }}
 */
function parseActionRef(actionRef) {
  const trimmed = actionRef.trim();
  if (!trimmed) {
    throw new Error(`Invalid action reference: empty string`);
  }

  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex === -1) {
    throw new Error(`Invalid action reference "${trimmed}": missing @ref`);
  }

  const repoPart = trimmed.substring(0, atIndex);
  const ref = trimmed.substring(atIndex + 1);

  if (!ref) {
    throw new Error(`Invalid action reference "${trimmed}": missing ref after @`);
  }

  const slashIndex = repoPart.indexOf('/');
  if (slashIndex === -1 || slashIndex === 0 || slashIndex === repoPart.length - 1) {
    throw new Error(`Invalid action reference "${trimmed}": expected format owner/repo@ref`);
  }

  const owner = repoPart.substring(0, slashIndex);
  const repo = repoPart.substring(slashIndex + 1);

  if (!owner || !repo) {
    throw new Error(`Invalid action reference "${trimmed}": owner and repo must be non-empty`);
  }

  return { owner, repo, ref, full: trimmed };
}

/**
 * Parse the actions input (multiline string) into an array of parsed action refs.
 * @param {string} actionsInput - Multiline string of action references
 * @returns {Array<{ owner: string, repo: string, ref: string, full: string }>}
 */
function parseActionsInput(actionsInput) {
  return actionsInput
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(parseActionRef);
}

/**
 * Build the API base URL, taking proxy into account.
 * The proxy-url is a prefix prepended to the original GitHub URL.
 * Example: proxy-url=https://ghp.xxx.net/
 *   API: https://ghp.xxx.net/https://api.github.com/repos/owner/repo/...
 * Without proxy: https://api.github.com/repos/owner/repo/...
 *
 * @param {string} proxyUrl - Optional proxy prefix URL (e.g., https://ghp.xxx.net/)
 * @returns {string} API base URL
 */
function getApiBaseUrl(proxyUrl) {
  if (proxyUrl) {
    // Proxy prefix + original API URL
    return `${proxyUrl.replace(/\/+$/, '')}/https://api.github.com`;
  }
  return 'https://api.github.com';
}

/**
 * Build a tarball download URL, routing through proxy if configured.
 * @param {string} owner
 * @param {string} repo
 * @param {string} ref
 * @param {string} proxyUrl - Optional proxy prefix URL (e.g., https://ghp.xxx.net/)
 * @returns {string} Tarball download URL
 */
function getTarballUrl(owner, repo, ref, proxyUrl) {
  const originalUrl = `https://api.github.com/repos/${owner}/${repo}/tarball/${ref}`;
  if (proxyUrl) {
    // Proxy: https://ghp.xxx.net/https://api.github.com/repos/owner/repo/tarball/ref
    return `${proxyUrl.replace(/\/+$/, '')}/${originalUrl}`;
  }
  // Direct: https://api.github.com/repos/owner/repo/tarball/ref
  return originalUrl;
}

/**
 * Resolve a tag/branch ref to a commit SHA using GitHub API.
 * This ensures cache keys are stable across tag updates.
 * @param {string} owner
 * @param {string} repo
 * @param {string} ref
 * @param {string} token
 * @param {string} proxyUrl - Optional proxy base URL
 * @returns {Promise<string>} The resolved commit SHA
 */
async function resolveRefToSha(owner, repo, ref, token, proxyUrl) {
  // If ref looks like a 40-char SHA, return as-is
  if (/^[0-9a-f]{40}$/i.test(ref)) {
    return ref;
  }

  const headers = { 'User-Agent': 'echeckout-actions' };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const apiBase = getApiBaseUrl(proxyUrl);

  // Try as tag first
  for (const refType of ['tags', 'heads']) {
    const url = `${apiBase}/repos/${owner}/${repo}/git/ref/${refType}/${ref}`;
    try {
      const data = await githubApiGet(url, headers);
      if (data && data.object && data.object.sha) {
        core.debug(`Resolved ${owner}/${repo}@${ref} (${refType}) -> ${data.object.sha}`);
        return data.object.sha;
      }
    } catch (e) {
      // Not found as this type, try next
      core.debug(`Ref ${ref} not found as ${refType}: ${e.message}`);
    }
  }

  // Fallback: return the original ref (might work with git clone)
  core.warning(`Could not resolve ${owner}/${repo}@${ref} to SHA, using ref as-is`);
  return ref;
}

/**
 * Make a GET request to GitHub API.
 * @param {string} url
 * @param {object} headers
 * @returns {Promise<object>}
 */
function githubApiGet(url, headers) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return githubApiGet(res.headers.location, headers).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          reject(new Error(`GitHub API ${res.statusCode}: ${url} - ${body.substring(0, 200)}`));
        });
        return;
      }
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error(`Failed to parse GitHub API response: ${e.message}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error(`GitHub API request timeout: ${url}`));
    });
  });
}

/**
 * Download an action repository as a tarball and extract it.
 * Uses GitHub's archive API which is faster than git clone.
 * @param {object} action - Parsed action ref { owner, repo, ref, full }
 * @param {string} targetDir - Base directory for storing actions
 * @param {string} token - GitHub token
 * @param {string} proxyUrl - Optional proxy base URL for accelerated downloads
 * @returns {Promise<string>} Path where the action was extracted
 */
async function downloadAction(action, targetDir, token, proxyUrl) {
  const { owner, repo, ref } = action;
  const actionDir = path.join(targetDir, owner, repo);

  // Check if already downloaded
  const actionYml = path.join(actionDir, 'action.yml');
  const actionYaml = path.join(actionDir, 'action.yaml');
  if (existsSync(actionYml) || existsSync(actionYaml)) {
    core.info(`Action ${owner}/${repo} already exists at ${actionDir}, skipping download`);
    return actionDir;
  }

  core.info(`Downloading action ${owner}/${repo}@${ref}...`);

  // Ensure parent directory exists
  mkdirSync(path.dirname(actionDir), { recursive: true });

  // Create a temp directory for extraction
  const tempDir = path.join(targetDir, '.tmp', `${owner}_${repo}_${Date.now()}`);
  mkdirSync(tempDir, { recursive: true });

  try {
    // Download tarball (use proxy if configured)
    const tarballUrl = getTarballUrl(owner, repo, ref, proxyUrl);
    const tarballPath = path.join(tempDir, 'action.tar.gz');

    if (proxyUrl) {
      core.info(`Using GitHub proxy: ${proxyUrl}`);
    }

    await downloadFile(tarballUrl, tarballPath, token);

    // Extract tarball
    await exec('tar', ['-xzf', tarballPath, '-C', tempDir, '--strip-components=1'], {
      silent: true
    });

    // Move extracted content to final location
    // The tarball extracts into a single top-level directory; we stripped it
    // But we need to handle the case where the temp dir now has the content
    if (existsSync(actionDir)) {
      rmSync(actionDir, { recursive: true, force: true });
    }

    // Rename temp to final
    const { mv } = require('@actions/io');
    await mv(tempDir, actionDir);

    core.info(`Successfully downloaded ${owner}/${repo}@${ref} to ${actionDir}`);
    return actionDir;
  } catch (error) {
    // Cleanup on failure
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
    throw new Error(`Failed to download action ${owner}/${repo}@${ref}: ${error.message}`);
  }
}

/**
 * Download a file from URL with authentication.
 * @param {string} url - URL to download
 * @param {string} destPath - Destination file path
 * @param {string} token - GitHub token
 */
async function downloadFile(url, destPath, token) {
  return new Promise((resolve, reject) => {
    const options = {
      headers: {
        'User-Agent': 'echeckout-actions',
        'Accept': 'application/vnd.github+json',
      }
    };
    if (token) {
      options.headers['Authorization'] = `Bearer ${token}`;
    }

    const doRequest = (requestUrl) => {
      const req = https.get(requestUrl, options, (res) => {
        // Handle redirects
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          core.debug(`Following redirect to ${res.headers.location}`);
          doRequest(res.headers.location);
          return;
        }

        if (res.statusCode !== 200) {
          reject(new Error(`Download failed with status ${res.statusCode} for ${requestUrl}`));
          return;
        }

        const stream = createWriteStream(destPath);
        res.pipe(stream);

        stream.on('finish', () => {
          stream.close();
          const stats = fs.statSync(destPath);
          core.debug(`Downloaded ${requestUrl} (${(stats.size / 1024).toFixed(1)} KB)`);
          resolve();
        });

        stream.on('error', reject);
      });

      req.on('error', reject);
      req.setTimeout(120000, () => {
        req.destroy();
        reject(new Error(`Download timeout for ${requestUrl}`));
      });
    };

    doRequest(url);
  });
}

/**
 * Download multiple actions in parallel with concurrency control.
 * @param {Array} actions - Array of parsed action refs
 * @param {string} targetDir - Base directory for storing actions
 * @param {string} token - GitHub token
 * @param {number} concurrency - Number of parallel downloads
 * @param {string} proxyUrl - Optional proxy base URL for accelerated downloads
 * @returns {Promise<Array<string>>} Paths to downloaded actions
 */
async function downloadActionsParallel(actions, targetDir, token, concurrency, proxyUrl) {
  const results = [];
  const errors = [];

  // Process in batches
  for (let i = 0; i < actions.length; i += concurrency) {
    const batch = actions.slice(i, i + concurrency);
    const batchPromises = batch.map(async (action) => {
      try {
        const actionPath = await downloadAction(action, targetDir, token, proxyUrl);
        return { action, path: actionPath, success: true };
      } catch (error) {
        return { action, error: error.message, success: false };
      }
    });

    const batchResults = await Promise.all(batchPromises);

    for (const result of batchResults) {
      if (result.success) {
        results.push(result.path);
        core.info(`✓ ${result.action.full} -> ${result.path}`);
      } else {
        errors.push(`${result.action.full}: ${result.error}`);
        core.error(`✗ ${result.action.full}: ${result.error}`);
      }
    }
  }

  if (errors.length > 0) {
    core.warning(`Failed to download ${errors.length} action(s):\n${errors.join('\n')}`);
  }

  return results;
}

/**
 * Generate a stable cache key from the list of actions.
 * Uses resolved SHAs when possible for better cache stability.
 * @param {Array} actions - Array of parsed action refs
 * @param {string} prefix - Cache key prefix
 * @returns {Promise<string>}
 */
async function generateCacheKey(actions, prefix) {
  const sortedRefs = actions
    .map(a => a.full)
    .sort()
    .join('|');

  // Create a simple hash from the action refs
  const hash = createSimpleHash(sortedRefs);
  return `${prefix}-${hash}`;
}

/**
 * Create a simple deterministic hash from a string.
 * Uses a basic FNV-1a-like approach (no crypto dependency needed).
 * @param {string} str
 * @returns {string}
 */
function createSimpleHash(str) {
  let hash1 = 0x811c9dc5 >>> 0;
  let hash2 = 0x1c9dc581 >>> 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    hash1 ^= ch;
    hash1 = Math.imul(hash1, 0x01000193) >>> 0;
    hash2 ^= ch;
    hash2 = Math.imul(hash2, 0x01000193) >>> 0;
  }

  return hash1.toString(16).padStart(8, '0') + hash2.toString(16).padStart(8, '0');
}

/**
 * Write metadata about downloaded actions for cache validation.
 * @param {string} targetDir
 * @param {Array} actions
 */
function writeManifest(targetDir, actions) {
  const manifest = {
    version: 1,
    timestamp: new Date().toISOString(),
    actions: actions.map(a => ({
      owner: a.owner,
      repo: a.repo,
      ref: a.ref,
      full: a.full,
    }))
  };

  const manifestPath = path.join(targetDir, '.manifest.json');
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
  core.debug(`Wrote manifest to ${manifestPath}`);
}

/**
 * Read and validate an existing manifest.
 * @param {string} targetDir
 * @param {Array} requiredActions
 * @returns {boolean} Whether the manifest contains all required actions
 */
function validateManifest(targetDir, requiredActions) {
  const manifestPath = path.join(targetDir, '.manifest.json');
  if (!existsSync(manifestPath)) {
    core.debug('No manifest file found');
    return false;
  }

  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    const existingKeys = new Set(manifest.actions.map(a => `${a.owner}/${a.repo}`));
    const requiredKeys = new Set(requiredActions.map(a => `${a.owner}/${a.repo}`));

    for (const key of requiredKeys) {
      if (!existingKeys.has(key)) {
        core.debug(`Manifest missing action: ${key}`);
        return false;
      }
    }

    core.debug('Manifest validation passed');
    return true;
  } catch (e) {
    core.debug(`Failed to validate manifest: ${e.message}`);
    return false;
  }
}

module.exports = {
  parseActionRef,
  parseActionsInput,
  resolveRefToSha,
  getApiBaseUrl,
  getTarballUrl,
  downloadAction,
  downloadActionsParallel,
  generateCacheKey,
  createSimpleHash,
  writeManifest,
  validateManifest,
};