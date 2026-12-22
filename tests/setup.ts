// Loaded by Jest via setupFilesAfterEnv. Importing here (in a file tsconfig includes)
// also registers the jest-dom matcher types for tsc, so `next build` type-checks the tests.
import '@testing-library/jest-dom';

// Media URLs are built on NEXTAUTH_URL; this is the host of buildMediaUrl in helpers/memoryBucket.
process.env.NEXTAUTH_URL ??= 'https://mb.example';
