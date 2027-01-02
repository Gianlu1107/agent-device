import { beforeEach, expect, test, vi } from 'vitest';
import type { ApplicationLifecycleRuntimeOperations } from '@agent-device/contracts/application-lifecycle-runtime';
import type { DeviceRotation } from '@agent-device/contracts/device';
import { AppError } from '@agent-device/kernel/errors';
import { bindTestCommandHost, createTestHostEnvironment } from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';
import { lifecycleOperationsSpy } from '../../../../__tests__/support/lifecycle-operations-spy.ts';
import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import { resolveBoundOrientationRuntime } from '../../../../execution/orientation-runtime.ts';
import { handleSessionCommands } from '../../../../__tests__/support/handlers/session-command-harness.ts';
import {
  dispatchApplicationLifecycleEffect,
  resolveOpenTargetFixture,
} from '../../../../__tests__/support/application-lifecycle-runtime-fixture.ts';
import { makeSession, makeSessionStore, noopInvoke } from './session-open-runtime.fixtures.ts';
import path from 'node:path';

const { mockResolveTargetDevice } = vi.hoisted(() => ({
  mockResolveTargetDevice: vi.fn(),
}));

vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-device/device-selection/dispatch-resolve')>();
  const { selectionFromResolveTargetDevice } =
    await import('../../../../__tests__/support/device-selection-stub.ts');
  return {
    ...actual,
    resolveTargetDevice: mockResolveTargetDevice,
    resolveTargetDeviceSelection: vi.fn(selectionFromResolveTargetDevice(mockResolveTargetDevice)),
  };
});
vi.mock('../../../../core/device/device-ready.ts', () => ({
  ensureDeviceReady: vi.fn(async () => {}),
}));
vi.mock('@agent-device/host-kit/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/process')>();
  return { ...actual, readProcessStartTime: vi.fn(() => 'test-process-start') };
});

bindTestCommandHost();

const androidDevice = {
  platform: 'android' as const,
  id: 'emulator-5554',
  name: 'Pixel_9_API_35',
  kind: 'emulator' as const,
  booted: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockResolveTargetDevice.mockResolvedValue(androidDevice);
  vi.mocked(resolveOpenTargetFixture).mockImplementation(async (_device, _direct, input) => ({
    appBundleId: input.target,
    appName: input.target,
  }));
  vi.mocked(dispatchApplicationLifecycleEffect).mockImplementation(async () => ({}));
});

test('orientation lock is passed to subsequent open and cleared by orientation auto', async () => {
  const sessionStore = makeSessionStore();
  const sessionName = 'android-orientation-lock';
  const session = makeSession(sessionName, androidDevice);
  sessionStore.publish(sessionName, session);
  const storedSession = sessionStore.get(sessionName)!;

  const setOrientation = vi.fn(async ({ rotation }: { rotation: DeviceRotation }) => ({
    orientation: rotation,
  }));
  const unlockOrientation = vi.fn(async () => {});
  const bindOrientation = () => ({
    platformServices: daemonPlatformServicesFixture(),
    inspectFacts: vi.fn(async () => ({
      device: { family: 'android' as const, kind: 'emulator' as const },
      owner: { kind: 'local-family' as const, family: 'android' as const },
      operations: { setOrientation: { available: true }, unlockOrientation: { available: true } },
    })) as never,
    bindDevice: vi.fn(async () => ({
      owner: { kind: 'local-family' as const, family: 'android' as const },
      operations: { setOrientation, unlockOrientation },
    })) as never,
  });

  const lockExec = await resolveBoundOrientationRuntime({
    device: androidDevice,
    positionals: ['landscape-left'],
    onOrientationChange: (rotation) => sessionStore.setLockedOrientation(sessionName, rotation),
    ...bindOrientation(),
  });
  if (!lockExec.ok) throw new Error('Expected lockExec to be ok');
  await lockExec.execute({
    dispatchContext: { appBundleId: storedSession.appBundleId },
  } as never);
  expect(sessionStore.getLockedOrientation(sessionName)).toBe('landscape-left');

  const openApplication = vi.fn<ApplicationLifecycleRuntimeOperations['openApplication']>(
    async () => ({ timing: {} }),
  );
  const { loader } = lifecycleOperationsSpy({ openApplication });

  await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    lifecycleOperationsLoader: loader,
    req: {
      token: 't',
      session: sessionName,
      command: 'open',
      positionals: ['com.example.portrait'],
      flags: { snapshot: false },
    },
    sessionName,
    logPath: path.join(sessionStore.resolveDaemonStateDir(), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(openApplication).toHaveBeenCalledWith(
    expect.objectContaining({ lockedOrientation: 'landscape-left' }),
  );

  const currentSession = sessionStore.get(sessionName)!;
  const autoExec = await resolveBoundOrientationRuntime({
    device: androidDevice,
    positionals: ['auto'],
    onOrientationChange: (rotation) => sessionStore.setLockedOrientation(sessionName, rotation),
    ...bindOrientation(),
  });
  if (!autoExec.ok) throw new Error('Expected autoExec to be ok');
  await autoExec.execute({
    dispatchContext: { appBundleId: currentSession.appBundleId },
  } as never);
  expect(sessionStore.getLockedOrientation(sessionName)).toBeUndefined();

  await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    lifecycleOperationsLoader: loader,
    req: {
      token: 't',
      session: sessionName,
      command: 'open',
      positionals: ['com.android.settings'],
      flags: { snapshot: false },
    },
    sessionName,
    logPath: path.join(sessionStore.resolveDaemonStateDir(), 'daemon.log'),
    sessionStore,
    invoke: noopInvoke,
  });

  expect(openApplication).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ lockedOrientation: expect.anything() }),
  );
});

test('orientation lock is recorded on settle failure with requestedRotation and ignored on non-Android', async () => {
  const onOrientationChange = vi.fn();
  const setOrientation = vi.fn(async () => {
    throw new AppError('COMMAND_FAILED', 'did not settle', { requestedRotation: 1 });
  });
  const bind = (family: 'android' | 'apple') => ({
    platformServices: daemonPlatformServicesFixture(),
    inspectFacts: vi.fn(async () => ({
      device: { family, kind: 'simulator' as const },
      owner: { kind: 'local-family' as const, family },
      operations: { setOrientation: { available: true } },
    })) as never,
    bindDevice: vi.fn(async () => ({
      owner: { kind: 'local-family' as const, family },
      operations: { setOrientation },
    })) as never,
  });

  const iosExec = await resolveBoundOrientationRuntime({
    device: { platform: 'apple', id: 'ios-1', name: 'iPhone', kind: 'simulator', booted: true },
    positionals: ['landscape-left'],
    onOrientationChange,
    ...bind('apple'),
  });
  if (!iosExec.ok) throw new Error('Expected iosExec to be ok');
  await expect(iosExec.execute({ dispatchContext: {} } as never)).rejects.toThrow('did not settle');
  expect(onOrientationChange).not.toHaveBeenCalled();

  const androidExec = await resolveBoundOrientationRuntime({
    device: androidDevice,
    positionals: ['landscape-left'],
    onOrientationChange,
    ...bind('android'),
  });
  if (!androidExec.ok) throw new Error('Expected androidExec to be ok');
  await expect(androidExec.execute({ dispatchContext: {} } as never)).rejects.toThrow(
    'did not settle',
  );
  expect(onOrientationChange).toHaveBeenCalledWith('landscape-left');
});
