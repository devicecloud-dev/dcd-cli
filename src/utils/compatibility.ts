import { ApiGateway } from '../gateways/api-gateway.js';
import type { AuthContext } from '../types/domain/auth.types.js';
import type { Notice } from '../services/notices.service.js';

export interface CompatibilityData {
  android: Record<string, string[]>;
  androidPlay: Record<string, string[]>;
  ios: Record<string, string[]>;
  maestro: {
    defaultVersion: string;
    latestVersion: string;
    supportedVersions: string[];
  };
  /** Active CLI notices, piggybacked onto the compatibility response by the API. */
  notices?: Notice[];
  /**
   * What `--framework e2e` can run. Absent from an API that predates it, and
   * `supportedVersions` is empty while it is not switched on: both mean no.
   */
  e2e?: {
    /** The exact `e2e` and `@e2e-dev/mobile` pairs, each with the agent-device version it pins. */
    supportedVersions?: Array<{
      agentDevice: string;
      e2e: string;
      mobile: string;
    }>;
    /** The most tests (result rows) one upload may have. */
    maxTests?: number;
    /** The largest project upload, in bytes. */
    maxProjectBytes?: number;
  };
}

let cachedCompatibilityData: CompatibilityData | null = null;

/**
 * The CLI / CI identity the API version-filters and targets notices by rides
 * on `auth.headers`, like on every other request (see resolveAuth).
 */
export async function fetchCompatibilityData(
  apiUrl: string,
  auth: AuthContext,
): Promise<CompatibilityData> {
  if (cachedCompatibilityData) {
    return cachedCompatibilityData;
  }

  try {
    const response = await fetch(`${apiUrl}/results/compatibility/data`, {
      headers: {
        'Content-Type': 'application/json',
        ...auth.headers,
      },
      method: 'GET',
    });

    if (!response.ok) {
      // Says why, such as a key whose access doesn't cover running tests,
      // rather than only the status code.
      await ApiGateway.handleApiError(response, 'Failed to fetch compatibility data');
    }

    const result = await response.json() as { data?: CompatibilityData; message?: string; statusCode: number };
    
    if (result.statusCode !== 200 || !result.data) {
      throw new Error(result.message || 'Failed to fetch compatibility data');
    }

    cachedCompatibilityData = result.data;
    return result.data;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to fetch compatibility data from API: ${errorMessage}`, {
      cause: error,
    });
  }
}

export function clearCompatibilityCache() {
  cachedCompatibilityData = null;
}