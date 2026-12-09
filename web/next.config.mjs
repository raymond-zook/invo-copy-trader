/**
 * Production: static export (plain HTML/JS) served by Caddy; all data from /api on the same origin.
 * Development (`npm run dev`): /api is proxied to the local API server on :4000.
 */
const isDev = process.env.NODE_ENV === 'development';
const nextConfig = {
  ...(isDev ? {} : { output: 'export' }),
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
  ...(isDev ? { skipTrailingSlashRedirect: true } : {}),
  ...(isDev ? { async rewrites() { return [{ source: '/api/:path*', destination: 'http://localhost:4000/api/:path*' }]; } } : {}),
};
export default nextConfig;
