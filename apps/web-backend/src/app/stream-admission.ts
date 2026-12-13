import type { RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

const MAX_CONCURRENT_REQUESTS = 32;

export function streamRateLimit(limit: number): RequestHandler {
    return rateLimit({
        windowMs: 60_000,
        limit,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        keyGenerator: (req) =>
            ipKeyGenerator(req.socket.remoteAddress ?? 'unknown'),
    });
}

export function limitConcurrentStreams(): RequestHandler {
    let active = 0;
    return (_req, res, next) => {
        if (active >= MAX_CONCURRENT_REQUESTS) {
            res.set('Retry-After', '2').status(503).json({
                message: 'Too many active media requests',
                status: 503,
            });
            return;
        }
        active++;
        const release = (): void => {
            res.off('close', release);
            res.off('finish', release);
            active--;
        };
        res.once('close', release);
        res.once('finish', release);
        next();
    };
}
