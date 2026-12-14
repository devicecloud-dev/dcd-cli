import { expect } from 'chai';

import { e2eListEnv, hostChildEnv } from '../../src/services/e2e/child-env.js';

/**
 * The environment of what `dcd` starts in an e2e project on this machine.
 * `e2e list` runs the project's own code, and through the MCP server an agent
 * picks the project, so what matters here is what is left out.
 */
describe("the environment of a command started in an e2e project", () => {
  const machine = {
    AWS_SECRET_ACCESS_KEY: 'a',
    CI: 'true',
    DCD_MCP_ENV_ALLOW: 'MODEL_KEY',
    DEVICE_CLOUD_API_KEY: 'b',
    GIT_DIR: '/elsewhere/.git',
    HOME: '/Users/dev',
    LANG: 'en_GB.UTF-8',
    MODEL_KEY: 'c',
    NODE_OPTIONS: '--require /elsewhere/hook.js',
    PATH: '/usr/local/bin:/usr/bin',
    TMPDIR: '/var/folders/x/T/',
    USER: 'dev',
    XDG_CONFIG_HOME: '/Users/dev/.config',
  };

  describe("this machine's part", () => {
    it('is where programs and the home and temporary folders are, and nothing else', () => {
      expect(hostChildEnv(machine, 'darwin')).to.deep.equal({
        HOME: '/Users/dev',
        PATH: '/usr/local/bin:/usr/bin',
        TMPDIR: '/var/folders/x/T/',
        XDG_CONFIG_HOME: '/Users/dev/.config',
      });
      expect(hostChildEnv(machine, 'linux')).to.deep.equal(
        hostChildEnv(machine, 'darwin'),
      );
    });

    it('leaves out a name that is not set', () => {
      expect(
        hostChildEnv({ HOME: undefined, PATH: '/usr/bin' }, 'linux'),
      ).to.deep.equal({ PATH: '/usr/bin' });
      expect(hostChildEnv({}, 'linux')).to.deep.equal({});
    });

    it('matches a name exactly where the system does', () => {
      expect(
        hostChildEnv({ home: '/x', Path: '/y', PATH: '/usr/bin' }, 'linux'),
      ).to.deep.equal({ PATH: '/usr/bin' });
    });

    it('on Windows takes what Node needs to start there, whatever the case of a name', () => {
      const windows = {
        APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
        ComSpec: 'C:\\Windows\\system32\\cmd.exe',
        DEVICE_CLOUD_API_KEY: 'b',
        HOME: 'C:\\Users\\dev',
        Path: 'C:\\Program Files\\nodejs',
        PATHEXT: '.COM;.EXE',
        ProgramFiles: 'C:\\Program Files',
        SystemRoot: 'C:\\Windows',
        TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp',
        USERNAME: 'dev',
        USERPROFILE: 'C:\\Users\\dev',
        windir: 'C:\\Windows',
      };

      expect(hostChildEnv(windows, 'win32')).to.deep.equal({
        APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
        ComSpec: 'C:\\Windows\\system32\\cmd.exe',
        Path: 'C:\\Program Files\\nodejs',
        PATHEXT: '.COM;.EXE',
        SystemRoot: 'C:\\Windows',
        TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp',
        USERPROFILE: 'C:\\Users\\dev',
        windir: 'C:\\Windows',
      });
    });
  });

  describe('what the list gets', () => {
    const constants = {
      CI: '1',
      DCD_E2E_HOSTED: '1',
      E2E_TELEMETRY_DISABLED: '1',
      NO_COLOR: '1',
    };

    it("is this machine's part, the run's own variables and the runner's constants", () => {
      expect(
        e2eListEnv({ APP_ENV: 'staging', MODEL_KEY: 'from-the-run' }, machine, 'linux'),
      ).to.deep.equal({
        ...constants,
        APP_ENV: 'staging',
        HOME: '/Users/dev',
        MODEL_KEY: 'from-the-run',
        PATH: '/usr/local/bin:/usr/bin',
        TMPDIR: '/var/folders/x/T/',
        XDG_CONFIG_HOME: '/Users/dev/.config',
      });
    });

    it('has nothing of this machine a run did not name', () => {
      const env = e2eListEnv({}, machine, 'linux');

      for (const name of [
        'AWS_SECRET_ACCESS_KEY',
        'DCD_MCP_ENV_ALLOW',
        'DEVICE_CLOUD_API_KEY',
        'GIT_DIR',
        'LANG',
        'MODEL_KEY',
        'NODE_OPTIONS',
        'USER',
      ]) {
        expect(env, name).not.to.have.property(name);
      }

      // The machine's own CI is not the run's: a runner always says CI=1.
      expect(env.CI).to.equal('1');
    });

    it('does not let a run replace what a runner sets, or where programs are found', () => {
      const env = e2eListEnv(
        {
          CI: '',
          DCD_E2E_HOSTED: '0',
          DCD_E2E_LEASE: '{"v":1}',
          E2E_TELEMETRY_DISABLED: '0',
          HOME: '/elsewhere',
          NO_COLOR: '',
          PATH: '/elsewhere/bin',
          SHELL: '/elsewhere/sh',
          TMPDIR: '/elsewhere/tmp',
          USER: 'someone',
        },
        machine,
        'linux',
      );

      expect(env).to.deep.equal({
        ...constants,
        HOME: '/Users/dev',
        PATH: '/usr/local/bin:/usr/bin',
        TMPDIR: '/var/folders/x/T/',
        XDG_CONFIG_HOME: '/Users/dev/.config',
      });
    });

    it("keeps a run's variable that only looks like one of those, where case matters", () => {
      const env = e2eListEnv({ ci: 'no', path: '/mine' }, machine, 'linux');

      expect(env.ci).to.equal('no');
      expect(env.path).to.equal('/mine');
      expect(env.PATH).to.equal('/usr/local/bin:/usr/bin');
    });

    it('on Windows does not let a run stand in for one by another case', () => {
      const env = e2eListEnv(
        { APP_ENV: 'staging', ci: 'no', PATH: 'C:\\elsewhere', systemroot: 'C:\\x' },
        { Path: 'C:\\Program Files\\nodejs', SystemRoot: 'C:\\Windows' },
        'win32',
      );

      expect(env).to.deep.equal({
        ...constants,
        APP_ENV: 'staging',
        Path: 'C:\\Program Files\\nodejs',
        SystemRoot: 'C:\\Windows',
      });
    });
  });
});
