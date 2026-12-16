# Security Specification — thebunny cammy POS

## 1. Data Invariants
1. **Single-Email Admin Authority**: Only the verified email `cake.258000@gmail.com` (`request.auth.token.email_verified == true`) is authorized as Admin/Owner. No user can self-assign admin privileges or read `settings/admin_security` or `owner_reports`.
2. **PII & KYC Isolation**: National ID card photos, selfies with ID, phone numbers, social handles, and payment slips live exclusively in `/bookings/{bookingId}` which is write-only on `create` for customers and readable/updatable/deletable strictly by Admin (or matching signed-in UID).
3. **Public Non-PII Queue Visibility**: `/availability/{slotId}` exposes only `cameraId`, `dateKey`, `startIso`, `endIso`, and `status` so customers can verify hourly/daily slot availability without leaking any PII, and guest `create` is bound atomically with `existsAfter` to a newly created `/bookings/{bookingId}`.
4. **Points & Stamp Integrity**: Customers cannot create or mutate `/members/{memberId}` or `/loyalty_passes/{phoneHash}`. Point redemptions and free-6th-rental claims on guest bookings are verified in rules against `/loyalty_passes/{phoneHash}`.
5. **Write-Only Condition Submissions**: `/condition_submissions/{submissionId}` accepts write-only `create` referencing an existing `/bookings/{bookingId}` and SHA-256 `phoneHash`; only Admin can `get`, `list`, or `delete`.
6. **Temporal & Size Bounds**: Every `createdAt`/`updatedAt` field must equal `request.time`. All IDs match `^[a-zA-Z0-9_\-]+$` with length <= 128, and all strings/images have strict `size()` ceilings.

## 2. The "Dirty Dozen" Attack Payloads
1. **Spoofed Admin Email (Unverified)**: Create/update `/cameras/cam1` with `email == 'cake.258000@gmail.com'` and `email_verified == false` -> `PERMISSION_DENIED`.
2. **Self-Assigned Loyalty Points**: Customer creates `/members/{uid}` with `points: 99999` or `tier: 'Black Studio'` -> `PERMISSION_DENIED`.
3. **Points Tampering on Update**: Customer updates `/members/{uid}` with `points: 500` -> `PERMISSION_DENIED`.
4. **Cross-User Booking Read (PII Scrape)**: User B attempts `get` or `list` on `/bookings` belonging to User A -> `PERMISSION_DENIED`.
5. **Identity Spoofing on Booking Create**: User A creates `/bookings/b1` with `customerUid: 'userB'` -> `PERMISSION_DENIED`.
6. **Status Shortcutting**: Customer creates `/bookings/b1` with `status: 'confirmed'` or `pointsAwarded: true` -> `PERMISSION_DENIED`.
7. **Shadow Field Injection**: Customer creates `/bookings/b1` with extra ghost field `isVerified: true` -> `PERMISSION_DENIED`.
8. **Orphaned Booking (Invalid Camera)**: Customer creates `/bookings/b1` with non-existent `cameraId: 'fake_cam'` -> `PERMISSION_DENIED`.
9. **Path ID Poisoning**: Customer creates `/bookings/` with 300-char ID or invalid characters `../admin` -> `PERMISSION_DENIED`.
10. **Client Timestamp Forgery**: Customer creates `/bookings/b1` with backdated `createdAt` not equal to `request.time` -> `PERMISSION_DENIED`.
11. **Terminal State Mutation**: Customer updates `/bookings/b1` when `status == 'returned'` -> `PERMISSION_DENIED`.
12. **Admin Security Exfiltration**: Non-admin authenticated user reads `/settings/admin_security` or `/owner_reports/rep1` -> `PERMISSION_DENIED`.
