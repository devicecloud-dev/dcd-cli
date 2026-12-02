import { expect } from 'chai';

import { getInstallMethod, getRuntime } from '../../src/utils/cli.js';

describe('getRuntime', () => {
  it('is bun when the runtime reports a Bun version', () => {
    expect(getRuntime({ node: '24.3.0', bun: '1.4.5' })).to.equal('bun');
  });

  it('is node when there is no Bun version', () => {
    expect(getRuntime({ node: '24.3.0' })).to.equal('node');
  });

  it('is node for this suite, which runs under Node', () => {
    expect(getRuntime()).to.equal('node');
    expect(getInstallMethod()).to.equal('npm');
  });
});
