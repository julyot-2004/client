
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

// ==========================================
// RATE LIMIT
// ==========================================

const turnLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Trop de demandes TURN. Réessayez plus tard.'
  }
});

// ==========================================
// GET METERED ICE SERVERS
// ==========================================

router.get(
  '/credentials',
  requireAuth,
  turnLimiter,
  async (req, res) => {
    try {
      const domain = process.env.METERED_APP_DOMAIN;
      const apiKey = process.env.METERED_TURN_API_KEY;

      if (!domain || !apiKey) {
        console.error('[TURN] Missing Metered configuration.');

        return res.status(503).json({
          success: false,
          message: 'Le service TURN n’est pas configuré.'
        });
      }

      // Validate application domain.
      const safeDomain = domain
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '');

      if (!/^[a-zA-Z0-9.-]+\.metered\.live$/.test(safeDomain)) {
        return res.status(500).json({
          success: false,
          message: 'Domaine Metered invalide.'
        });
      }

      // Build official Metered endpoint.
      const endpoint = new URL(
        `/api/v1/turn/credentials`,
        `https://${safeDomain}`
      );

      endpoint.searchParams.set('apiKey', apiKey);

      // Request the ICE servers array.
      const response = await fetch(endpoint, {
        method: 'GET',
        headers: {
          Accept: 'application/json'
        },
        signal: AbortSignal.timeout(15000)
      });

      if (!response.ok) {
        const details = await response.text();

        console.error('[TURN] Metered API error:', {
          status: response.status,
          details: details.slice(0, 300)
        });

        return res.status(502).json({
          success: false,
          message: 'Impossible de récupérer les serveurs TURN.'
        });
      }

      const iceServers = await response.json();

      if (
        !Array.isArray(iceServers) ||
        iceServers.length === 0
      ) {
        console.error('[TURN] Invalid ICE servers response.');

        return res.status(502).json({
          success: false,
          message: 'Configuration ICE invalide.'
        });
      }

      // Do not cache TURN credentials.
      res.setHeader('Cache-Control', 'no-store, private');

      console.log('[TURN] ICE servers successfully retrieved.');

      return res.status(200).json({
        success: true,
        iceServers
      });

    } catch (error) {
      console.error('[TURN] Request failed:', error.message);

      return res.status(502).json({
        success: false,
        message: 'Service TURN temporairement indisponible.'
      });
    }
  }
);

export default router;
