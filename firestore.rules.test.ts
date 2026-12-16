import { assertFails, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { readFileSync } from 'node:fs';

/**
 * Security Rules Verification Spec for thebunny cammy POS.
 * Run with Firebase Emulator Suite (`firebase emulators:exec`) when available.
 */
export async function runDirtyDozenChecks() {
  const testEnv = await initializeTestEnvironment({
    projectId: 'thebunny-cammy-test',
    firestore: {
      rules: readFileSync('firestore.rules', 'utf8'),
    },
  });

  const userA = testEnv.authenticatedContext('userA', {
    email: 'customerA@example.com',
    email_verified: true,
  });
  const userB = testEnv.authenticatedContext('userB', {
    email: 'customerB@example.com',
    email_verified: true,
  });
  const spoofedAdmin = testEnv.authenticatedContext('spoof', {
    email: 'cake.258000@gmail.com',
    email_verified: false,
  });

  await assertFails(
    spoofedAdmin.firestore().collection('cameras').doc('cam_1').set({ name: 'Hack' })
  );
  await assertFails(
    userA.firestore().collection('members').doc('userA').set({
      uid: 'userA',
      displayName: 'User A',
      email: 'customerA@example.com',
      points: 9999,
      totalOrders: 0,
      totalSpent: 0,
      tier: 'Black Studio',
    })
  );
  await assertFails(
    userB.firestore().collection('settings').doc('admin_security').get()
  );
  await assertFails(
    userA.firestore().collection('owner_reports').doc('rep_1').get()
  );

  await testEnv.cleanup();
}
