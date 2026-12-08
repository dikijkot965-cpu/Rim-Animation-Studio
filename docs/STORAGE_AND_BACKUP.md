# Storage and backup policy

## Current release (v0.6.0)

- `.rimanim` project documents are stored in IndexedDB (`projects` object store).
- Imported binary assets are stored as Blob records in IndexedDB (`assets` object store).
- Character DNA stores references to asset IDs; the binary files are not embedded in project JSON.
- The UI displays browser quota estimates and can request persistent browser storage.
- Users can download assets individually and export `.rimanim` project documents.

This is device- and browser-profile-local storage. It does not synchronize to a second device, does not upload to Cloudflare, and is not a guaranteed backup. Browser storage can be removed by the user, operating system, or browser under storage pressure. Export important projects and assets separately.

## Planned cloud architecture

1. Supabase Auth identifies the user. Supabase Postgres stores project metadata, ownership, asset metadata, hashes, and permissions.
2. Cloudflare R2 stores original images, artwork, video clips, rendered frames, and final MP4 files in private buckets.
3. The browser requests a short-lived signed upload/download URL from an authenticated server endpoint. Never place R2 secret keys in frontend code.
4. Large media uploads use multipart/resumable upload, content-length limits, checksum verification, retry with backoff, and an upload manifest.
5. Render workers write outputs to R2 and update durable job status in the database.
6. Project restore verifies manifest version and asset hashes before opening a project.

## Required safeguards before cloud release

- Per-user and per-project authorization on every metadata and signing endpoint.
- Private-by-default objects; no public bucket listing.
- Signed URLs with short expiration and least-privilege operations.
- Storage quotas, user-visible usage, and explicit retention/deletion.
- Retry-safe uploads and idempotent render jobs.
- Export/restore tests, including missing asset and interrupted upload cases.
- Clear indication of local-only, uploading, synced, and backup states.

Supabase Cloud Sync now transfers assets referenced by Character DNA using revision-bound manifests and SHA-256 verification. Arbitrary media-library synchronization, large video sources, conflict UI and cross-device live verification are not yet complete.