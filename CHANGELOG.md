# Changelog

## [5.18.1](https://github.com/devicecloud-dev/dcd-cli/compare/v5.18.0...v5.18.1) (2026-12-22)


### Dependencies

* bump the minor-and-patch group with 10 updates ([#403](https://github.com/devicecloud-dev/dcd-cli/issues/403)) ([dc30db4](https://github.com/devicecloud-dev/dcd-cli/commit/dc30db476448c9821de22fdaedefd7482c91f547))
* bump the minor-and-patch group with 7 updates ([#405](https://github.com/devicecloud-dev/dcd-cli/issues/405)) ([89cfa04](https://github.com/devicecloud-dev/dcd-cli/commit/89cfa04978878a67f12db70a7db9c5a3220bc001))

## [5.18.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.17.0...v5.18.0) (2026-12-14)


### Features

* **cloud:** run e2e projects with --framework e2e (experimental) ([#397](https://github.com/devicecloud-dev/dcd-cli/issues/397)) ([aa65114](https://github.com/devicecloud-dev/dcd-cli/commit/aa6511447fd75131566fe4dccfa723049c54cd11))
* **e2e:** ask for the agent-device version this e2e speaks ([#396](https://github.com/devicecloud-dev/dcd-cli/issues/396)) ([9c6b9c8](https://github.com/devicecloud-dev/dcd-cli/commit/9c6b9c8b3cbf7cfafcc329c00dde821077091edc))
* **e2e:** keep a leased session open until release ([#399](https://github.com/devicecloud-dev/dcd-cli/issues/399)) ([abf433a](https://github.com/devicecloud-dev/dcd-cli/commit/abf433a30cac2957b76514a1816b08c8c4896efa))
* **encryption:** accept a hybrid X25519 + ML-KEM-768 KEK and wrap uploads with it ([#400](https://github.com/devicecloud-dev/dcd-cli/issues/400)) ([3fb20a5](https://github.com/devicecloud-dev/dcd-cli/commit/3fb20a5a73ea04d865736922144453453e4504c6))
* **mcp:** add dcd_retry_test to retry failed tests over MCP ([#393](https://github.com/devicecloud-dev/dcd-cli/issues/393)) ([23e2923](https://github.com/devicecloud-dev/dcd-cli/commit/23e2923c41109a6d5b8f2f713c32ac4ecc351a46))
* **retry:** show why each skipped test could not be retried ([#390](https://github.com/devicecloud-dev/dcd-cli/issues/390)) ([92bfb95](https://github.com/devicecloud-dev/dcd-cli/commit/92bfb951096fad2674d9a8869117462ed61f46dc))


### Bug Fixes

* **download:** cancel a bundle response the download gives up on ([#391](https://github.com/devicecloud-dev/dcd-cli/issues/391)) ([b715a84](https://github.com/devicecloud-dev/dcd-cli/commit/b715a8419f4f1cb0184c13d563ce07fd5b910ef8))
* **install:** require a release signature unless the version is pinned ([#394](https://github.com/devicecloud-dev/dcd-cli/issues/394)) ([906ad6b](https://github.com/devicecloud-dev/dcd-cli/commit/906ad6b66415a8a3ebf0f7f3cfb4869e33594b6e))
* **retry:** name each test's device as dcd status does ([#401](https://github.com/devicecloud-dev/dcd-cli/issues/401)) ([b6ed979](https://github.com/devicecloud-dev/dcd-cli/commit/b6ed979775068c1cc932911dc4dcdd6546980a2c))
* **retry:** name the tests an upload retry skipped, and each row's device ([#388](https://github.com/devicecloud-dev/dcd-cli/issues/388)) ([55019f3](https://github.com/devicecloud-dev/dcd-cli/commit/55019f302ba632ca4107fe2265983aaa78c1558c))

## [5.17.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.16.0...v5.17.0) (2026-12-07)


### Features

* remove iPhone 16 Pro, Allure & html-detailed ([#386](https://github.com/devicecloud-dev/dcd-cli/issues/386)) ([1617431](https://github.com/devicecloud-dev/dcd-cli/commit/161743156b1e272e4c20a4f47c9d5bb77e82fe48))
* sign release binaries ([#382](https://github.com/devicecloud-dev/dcd-cli/issues/382)) ([9da7637](https://github.com/devicecloud-dev/dcd-cli/commit/9da76376df9bd61bfc31fbea3b37ad51f9968ce5))
* **api:** send the runtime (bun or node) with the CLI identity headers ([#377](https://github.com/devicecloud-dev/dcd-cli/issues/377)) ([ed3c255](https://github.com/devicecloud-dev/dcd-cli/commit/ed3c2554132c8e3e58865ecf1fa73bb54f8c3d71))
* **device:** show the session's locale in dcd device status ([#374](https://github.com/devicecloud-dev/dcd-cli/issues/374)) ([ee995df](https://github.com/devicecloud-dev/dcd-cli/commit/ee995df83288a2309ebf1f721d09dd9d490eb6c9))
* **retry:** add dcd retry to rerun failed tests ([#370](https://github.com/devicecloud-dev/dcd-cli/issues/370)) ([e0d5827](https://github.com/devicecloud-dev/dcd-cli/commit/e0d58278672cf381879641590f4da9429ecfd517))
* **upload:** record iOS executable architectures in binary metadata ([#380](https://github.com/devicecloud-dev/dcd-cli/issues/380)) ([1d3f2b4](https://github.com/devicecloud-dev/dcd-cli/commit/1d3f2b4a525f6dc936d5f2deff40eb079593fa06))


### Bug Fixes

* **cloud:** mask -e values in the options summary and debug log ([#376](https://github.com/devicecloud-dev/dcd-cli/issues/376)) ([6776b6e](https://github.com/devicecloud-dev/dcd-cli/commit/6776b6e63265c25e2d514f9ef70d0751bf179754))
* **release:** publish the beta tarball by its ./ path ([#385](https://github.com/devicecloud-dev/dcd-cli/issues/385)) ([f3d68af](https://github.com/devicecloud-dev/dcd-cli/commit/f3d68af55bd56f534b2abd74bd7f8cf11d3f7478))

## [5.16.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.15.0...v5.16.0) (2026-11-30)


### Features

* **e2e:** link each test's video to its part of the session recording ([#362](https://github.com/devicecloud-dev/dcd-cli/issues/362)) ([924181e](https://github.com/devicecloud-dev/dcd-cli/commit/924181effca63f04bb7e16542988f862916560d6))
* **e2e:** run e2e tests on DeviceCloud devices with @devicecloud.dev/dcd/e2e ([#346](https://github.com/devicecloud-dev/dcd-cli/issues/346)) ([d772c53](https://github.com/devicecloud-dev/dcd-cli/commit/d772c533bf56165292e30420a0598f21469af86a))
* **e2e:** set the device's locale from the e2e provider ([#355](https://github.com/devicecloud-dev/dcd-cli/issues/355)) ([ba43df4](https://github.com/devicecloud-dev/dcd-cli/commit/ba43df49e655d54f3e78fab9d6ce853213c7d0e7))
* **encryption:** always encrypt uploads; ignore --no-encrypt and DCD_ENCRYPT=0 ([#363](https://github.com/devicecloud-dev/dcd-cli/issues/363)) ([a2c4f76](https://github.com/devicecloud-dev/dcd-cli/commit/a2c4f76c19f471f363636bd2e8a3fbdf85e7016a))
* **telemetry:** honour DO_NOT_TRACK, and document what telemetry sends ([#364](https://github.com/devicecloud-dev/dcd-cli/issues/364)) ([422012a](https://github.com/devicecloud-dev/dcd-cli/commit/422012a7c8ad73dbf1ffa1e7305e58e90c86668d))
* **upload:** upload straight to the final storage path with a signed token ([#360](https://github.com/devicecloud-dev/dcd-cli/issues/360)) ([00b2807](https://github.com/devicecloud-dev/dcd-cli/commit/00b2807f59138737fb00a112d088d4c96a884fe2))


### Bug Fixes

* keep chalk's colour output in nested and multi-line text ([#353](https://github.com/devicecloud-dev/dcd-cli/issues/353)) ([bb273f0](https://github.com/devicecloud-dev/dcd-cli/commit/bb273f0f88d5cc7bc9d123f5e7eda50103df1993))
* **artifacts:** save into a folder given as the artifacts path, and d… ([#354](https://github.com/devicecloud-dev/dcd-cli/issues/354)) ([9d9adc2](https://github.com/devicecloud-dev/dcd-cli/commit/9d9adc2065c9787399422651e5cfb57740b186b9))
* **device:** drop iOS 17 from the help text ([#356](https://github.com/devicecloud-dev/dcd-cli/issues/356)) ([c3e0fdf](https://github.com/devicecloud-dev/dcd-cli/commit/c3e0fdfc49ffb73a9ee49e041ef6d929968d1f86))
* **download:** show a manifest 400/403/404 instead of re-requesting the inline route ([#357](https://github.com/devicecloud-dev/dcd-cli/issues/357)) ([03c01df](https://github.com/devicecloud-dev/dcd-cli/commit/03c01dfc256081aede92d8250f1f2f398465250a))
* **upload:** refresh the upload token when Storage reports it expired ([#361](https://github.com/devicecloud-dev/dcd-cli/issues/361)) ([161c428](https://github.com/devicecloud-dev/dcd-cli/commit/161c4284af227d119439ffe92420c387f11b2e1d))
* **upload:** send resumable uploads to the configured Supabase URL ([#358](https://github.com/devicecloud-dev/dcd-cli/issues/358)) ([edf10a7](https://github.com/devicecloud-dev/dcd-cli/commit/edf10a7e9d46dcd50660188da8c4c02f00a8bfcf))
* **upload:** send Storage uploads with fetch in the standalone binary ([#359](https://github.com/devicecloud-dev/dcd-cli/issues/359)) ([e03a78e](https://github.com/devicecloud-dev/dcd-cli/commit/e03a78ed4cdf25eeeb074d667b3b418646715019))


### Dependencies

* bump the minor-and-patch group with 3 updates ([#348](https://github.com/devicecloud-dev/dcd-cli/issues/348)) ([64f0942](https://github.com/devicecloud-dev/dcd-cli/commit/64f0942ab1244656aabec30785ca3ef30d04969e))


### Code Refactoring

* replace chalk with node:util styleText ([#352](https://github.com/devicecloud-dev/dcd-cli/issues/352)) ([2e2377b](https://github.com/devicecloud-dev/dcd-cli/commit/2e2377bfd357bdebfd7a69beb7122d65e8af4818))

## [5.15.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.14.1...v5.15.0) (2026-11-19)


### Features

* **artifacts:** download one flow's artifacts with --result-id or --flow ([#338](https://github.com/devicecloud-dev/dcd-cli/issues/338)) ([3659af3](https://github.com/devicecloud-dev/dcd-cli/commit/3659af364f989a97ec092a31a6bf8b2ee24460de))
* **device:** keep agents to their own device sessions ([#340](https://github.com/devicecloud-dev/dcd-cli/issues/340)) ([74e951f](https://github.com/devicecloud-dev/dcd-cli/commit/74e951f5b1e51231a6b84ae3c4e2e2c51cb48ace))
* **device:** save full-size PNG screenshots ([#343](https://github.com/devicecloud-dev/dcd-cli/issues/343)) ([1325da8](https://github.com/devicecloud-dev/dcd-cli/commit/1325da84e96b2e84d8922e6930c5cc00bab88aa8))


### Bug Fixes

* **artifacts:** fail on an incomplete ZIP instead of reporting success ([#337](https://github.com/devicecloud-dev/dcd-cli/issues/337)) ([e4b18b2](https://github.com/devicecloud-dev/dcd-cli/commit/e4b18b2c9cdbbc352cd96eb76074a4524a7298e2))
* **device:** make dcd device safer to script and to drive from an agent ([#341](https://github.com/devicecloud-dev/dcd-cli/issues/341)) ([860ffb8](https://github.com/devicecloud-dev/dcd-cli/commit/860ffb8c14a9cd1bb8031a33dc6490707befb34b))

## [5.14.1](https://github.com/devicecloud-dev/dcd-cli/compare/v5.14.0...v5.14.1) (2026-11-17)


### Bug Fixes

* device locales take a 2-3 letter code; correct m4 & m1 runner type notes; explain encryption flag ([#333](https://github.com/devicecloud-dev/dcd-cli/issues/333)) ([191eda2](https://github.com/devicecloud-dev/dcd-cli/commit/191eda2b241e91b64b52bf92383f69b649f5493f))

## [5.14.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.13.0...v5.14.0) (2026-11-17)


### Features

* dcd settings command and dcd_get_team_settings MCP tool ([#325](https://github.com/devicecloud-dev/dcd-cli/issues/325)) ([61f4e91](https://github.com/devicecloud-dev/dcd-cli/commit/61f4e91e105afa7790495bc2cf7dc956adda3699))
* open link command, device location and timeout options ([#327](https://github.com/devicecloud-dev/dcd-cli/issues/327)) ([7a20e48](https://github.com/devicecloud-dev/dcd-cli/commit/7a20e48611bd7caec1089d0d277279f8f8192cbc))


### Bug Fixes

* explain and stop retrying when an API key's access doesn't cover a call ([#326](https://github.com/devicecloud-dev/dcd-cli/issues/326)) ([b5d8305](https://github.com/devicecloud-dev/dcd-cli/commit/b5d83059936d007f62a8a0ad46e353c5665e8bcf))
* **artifacts:** record why a bundle download falls back to the inline endpoint ([#324](https://github.com/devicecloud-dev/dcd-cli/issues/324)) ([e539bd7](https://github.com/devicecloud-dev/dcd-cli/commit/e539bd77cef42c132b50947f0eb6a5d13aff1ebc))


### Dependencies

* bump the minor-and-patch group with 5 updates ([#322](https://github.com/devicecloud-dev/dcd-cli/issues/322)) ([4811f20](https://github.com/devicecloud-dev/dcd-cli/commit/4811f203e85d24d8e5ee159db7184b633233ff1e))


### Code Refactoring

* **auth:** refresh `dcd login` sessions through the API, not Supabase ([#313](https://github.com/devicecloud-dev/dcd-cli/issues/313)) ([ec778b2](https://github.com/devicecloud-dev/dcd-cli/commit/ec778b2de43b724ff5e8c323c67700ebfeea9cf1))

## [5.13.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.12.1...v5.13.0) (2026-11-13)


### Features

* drop iPhone 16 Pro Max and gpu1 from help text (removed 9 Nov 2026) ([#302](https://github.com/devicecloud-dev/dcd-cli/issues/302)) ([55fb4a1](https://github.com/devicecloud-dev/dcd-cli/commit/55fb4a196a086c4346f554e1c28633b70113e396))
* **auth:** say when a dcd login session has expired ([#303](https://github.com/devicecloud-dev/dcd-cli/issues/303)) ([9fafa2f](https://github.com/devicecloud-dev/dcd-cli/commit/9fafa2f62347dd77debd46874d59bd599abc358b))
* **device:** tap, type, swipe and press-key subcommands ([#310](https://github.com/devicecloud-dev/dcd-cli/issues/310)) ([12f4da5](https://github.com/devicecloud-dev/dcd-cli/commit/12f4da5dc1d2b742239f2a6c0ae4d669c978d9f3))
* **mcp:** set up Codex with dcd mcp install, and document every hosted client ([#306](https://github.com/devicecloud-dev/dcd-cli/issues/306)) ([dab495b](https://github.com/devicecloud-dev/dcd-cli/commit/dab495bf501059b2866ead21603b3693ae14dcbc))


### Bug Fixes

* **device:** keep a missing --text on `type` inside the --json envelope ([#311](https://github.com/devicecloud-dev/dcd-cli/issues/311)) ([9f16ca2](https://github.com/devicecloud-dev/dcd-cli/commit/9f16ca2dfc3159b827c1447c3e9287933eff2de8))
* **device:** make --maestro a no-op now that device sessions have one engine ([#317](https://github.com/devicecloud-dev/dcd-cli/issues/317)) ([07df107](https://github.com/devicecloud-dev/dcd-cli/commit/07df10717c556b212caf7e233a0850142d20d92a))
* **mcp:** find code and claude .cmd shims on Windows ([#286](https://github.com/devicecloud-dev/dcd-cli/issues/286)) ([18efa4f](https://github.com/devicecloud-dev/dcd-cli/commit/18efa4f3309d8a7d2719720c10e3195bc708ad2d))
* **mcp:** say why a tool is missing in read-only mode ([#307](https://github.com/devicecloud-dev/dcd-cli/issues/307)) ([9a54e3a](https://github.com/devicecloud-dev/dcd-cli/commit/9a54e3a21b3175fd67158dc68be071099b7c8cb7))


### Dependencies

* bump @supabase/supabase-js from 2.118.0 to 2.119.0 in the minor-and-patch group across 1 directory ([#304](https://github.com/devicecloud-dev/dcd-cli/issues/304)) ([f5db0b0](https://github.com/devicecloud-dev/dcd-cli/commit/f5db0b0376ba1b07f15ba6d5dfb5b3065cfbd0f7))


### Code Refactoring

* **auth:** stop calling Supabase directly for logout, login checks and live status ([#312](https://github.com/devicecloud-dev/dcd-cli/issues/312)) ([14ae83d](https://github.com/devicecloud-dev/dcd-cli/commit/14ae83dc50018ac70a1a5d7ed4c75fd854e3e0c6))

## [5.12.1](https://github.com/devicecloud-dev/dcd-cli/compare/v5.12.0...v5.12.1) (2026-11-13)


### Bug Fixes

* treat dev-api.devicecloud.dev as the dev environment ([#314](https://github.com/devicecloud-dev/dcd-cli/issues/314)) ([d65131f](https://github.com/devicecloud-dev/dcd-cli/commit/d65131f8d11db684c3c66cfb46287b9b8dbda80b))


### Dependencies

* raise the hono override to 4.13.16 for new moderate advisories ([bcbcc2f](https://github.com/devicecloud-dev/dcd-cli/commit/bcbcc2ff6296b9e2bfe42acaf691b9ebf8efac47))

## [5.12.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.11.1...v5.12.0) (2026-11-06)


### Features

* **report:** deprecate allure and html-detailed, removed on 7 Decemb… ([#298](https://github.com/devicecloud-dev/dcd-cli/issues/298)) ([9bfcdb9](https://github.com/devicecloud-dev/dcd-cli/commit/9bfcdb9105e4115649e23863476ad9d5a33170c4))
* **report:** deprecate allure and html-detailed, removed on 7 December 2026 ([9bfcdb9](https://github.com/devicecloud-dev/dcd-cli/commit/9bfcdb9105e4115649e23863476ad9d5a33170c4))


### Bug Fixes

* **device:** a start that got no answer says a session may still have started ([7015a77](https://github.com/devicecloud-dev/dcd-cli/commit/7015a776740d796d8d944560e3993710debab256))
* **device:** a start that got no answer says a session may still have… ([#297](https://github.com/devicecloud-dev/dcd-cli/issues/297)) ([7015a77](https://github.com/devicecloud-dev/dcd-cli/commit/7015a776740d796d8d944560e3993710debab256))
* **install:** reject a DCD_VERSION that isn't a release version ([#296](https://github.com/devicecloud-dev/dcd-cli/issues/296)) ([4a2719c](https://github.com/devicecloud-dev/dcd-cli/commit/4a2719c9cae70eba7a12a952d84a43e49f2f370f))


### Miscellaneous

* pin the 5.12.0 promotion ([2d1ad50](https://github.com/devicecloud-dev/dcd-cli/commit/2d1ad50bd89669805812efd920804c4dce1e410f))

## [5.11.1](https://github.com/devicecloud-dev/dcd-cli/compare/v5.11.0...v5.11.1) (2026-11-02)


### Bug Fixes

* **cloud:** show notices before rejecting an unsupported iOS device o… ([#289](https://github.com/devicecloud-dev/dcd-cli/issues/289)) ([ac75b8f](https://github.com/devicecloud-dev/dcd-cli/commit/ac75b8f5f2be75c352fc63baac6b8027570c0a2f))
* **cloud:** show notices before rejecting an unsupported iOS device or version ([ac75b8f](https://github.com/devicecloud-dev/dcd-cli/commit/ac75b8f5f2be75c352fc63baac6b8027570c0a2f))
* **device:** drop iOS 17 and five iOS devices, and mirror the iPhone … ([#288](https://github.com/devicecloud-dev/dcd-cli/issues/288)) ([86acd62](https://github.com/devicecloud-dev/dcd-cli/commit/86acd62c2ab04efb33f42f481898904c4f719d43))
* **device:** drop iOS 17 and five iOS devices, and mirror the iPhone 16 / iOS 26 default ([86acd62](https://github.com/devicecloud-dev/dcd-cli/commit/86acd62c2ab04efb33f42f481898904c4f719d43))
* **device:** keep iOS 17, iPhone 16 Pro and iPhone 16 Pro Max in the … ([#290](https://github.com/devicecloud-dev/dcd-cli/issues/290)) ([e8bf432](https://github.com/devicecloud-dev/dcd-cli/commit/e8bf43272aae7c218dd89dbb2dea275f773eca1e))
* **device:** keep iOS 17, iPhone 16 Pro and iPhone 16 Pro Max in the help text ([e8bf432](https://github.com/devicecloud-dev/dcd-cli/commit/e8bf43272aae7c218dd89dbb2dea275f773eca1e))


### Dependencies

* bump the minor-and-patch group across 1 directory with 4 updates ([#291](https://github.com/devicecloud-dev/dcd-cli/issues/291)) ([2002ad3](https://github.com/devicecloud-dev/dcd-cli/commit/2002ad3ff194831db17dc66e16cdfd6f9d3d2f25))


### Miscellaneous

* pin the 5.11.1 promotion ([3b7bcf3](https://github.com/devicecloud-dev/dcd-cli/commit/3b7bcf37f69ced75c6e768c6e1efe0a893b83b3e))

## [5.11.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.10.0...v5.11.0) (2026-10-27)


### Features

* **api:** send the CLI version and CI identity on every API request ([#277](https://github.com/devicecloud-dev/dcd-cli/issues/277)) ([7d751d2](https://github.com/devicecloud-dev/dcd-cli/commit/7d751d299bc70e278b3a3edc352db12cbf9c666c))
* **cloud:** say which flows use extended runtime, and that they cost 2x ([#272](https://github.com/devicecloud-dev/dcd-cli/issues/272)) ([7be9899](https://github.com/devicecloud-dev/dcd-cli/commit/7be9899fbeb2916ac16b18584845193ff309bdea))
* **device:** add dcd device and dcd mcp for Agent Devices ([#260](https://github.com/devicecloud-dev/dcd-cli/issues/260)) ([8d87e67](https://github.com/devicecloud-dev/dcd-cli/commit/8d87e672d2d5bfd83d4538824ebe690ce0390a37))
* **device:** bundle only the files a directory's flows use ([#275](https://github.com/devicecloud-dev/dcd-cli/issues/275)) ([7b31b1e](https://github.com/devicecloud-dev/dcd-cli/commit/7b31b1e787cebd5d7b3ecba13b2e9acb70b060f9))
* **device:** inspect --all, element state, and screen text on a failed run ([#273](https://github.com/devicecloud-dev/dcd-cli/issues/273)) ([85cde1a](https://github.com/devicecloud-dev/dcd-cli/commit/85cde1af113dc12e2630fee739eb280d9c9b9ef2))
* **encrypt:** list --encrypt in --help now encryption is on by default (dcd[#1138](https://github.com/devicecloud-dev/dcd-cli/issues/1138)) ([8d87e67](https://github.com/devicecloud-dev/dcd-cli/commit/8d87e672d2d5bfd83d4538824ebe690ce0390a37))
* **mcp:** add dcd mcp install, and lead the docs with the standalone binary ([#267](https://github.com/devicecloud-dev/dcd-cli/issues/267)) ([8bff82e](https://github.com/devicecloud-dev/dcd-cli/commit/8bff82e4ed6fb06cedefca0d942bbd1ac349857c))
* polish the install script and the progress spinner ([#264](https://github.com/devicecloud-dev/dcd-cli/issues/264)) ([eb7881f](https://github.com/devicecloud-dev/dcd-cli/commit/eb7881fe397ade839616fdef1fdec6f57268fd0c)), closes [#90](https://github.com/devicecloud-dev/dcd-cli/issues/90)
* **upload:** record APK CPU architectures in binary metadata ([#269](https://github.com/devicecloud-dev/dcd-cli/issues/269)) ([5f4c45e](https://github.com/devicecloud-dev/dcd-cli/commit/5f4c45ee24dcf80762417e52d9f053cac34ef02a))


### Bug Fixes

* **device:** don't crash when no browser opener is installed ([#265](https://github.com/devicecloud-dev/dcd-cli/issues/265)) ([2e566ef](https://github.com/devicecloud-dev/dcd-cli/commit/2e566ef1bff7484409f2a3e4660c25ca58550847))
* **device:** drop Pixel 6 Pro and Pixel 7 Pro, and mirror the Pixel 1… ([#268](https://github.com/devicecloud-dev/dcd-cli/issues/268)) ([b07af33](https://github.com/devicecloud-dev/dcd-cli/commit/b07af33c5b7ececf68d80e6e26fbd6cd33ff488d))
* **device:** drop Pixel 6 Pro and Pixel 7 Pro, and mirror the Pixel 10 default ([b07af33](https://github.com/devicecloud-dev/dcd-cli/commit/b07af33c5b7ececf68d80e6e26fbd6cd33ff488d))
* **device:** fit start's next steps to the session, and explain dcd mcp ([#266](https://github.com/devicecloud-dev/dcd-cli/issues/266)) ([13a7158](https://github.com/devicecloud-dev/dcd-cli/commit/13a7158d032fc089e8ad54540cc939c4a5bd33a7))
* **device:** say "since", not "asked", when a person took control unasked ([#279](https://github.com/devicecloud-dev/dcd-cli/issues/279)) ([ec422fd](https://github.com/devicecloud-dev/dcd-cli/commit/ec422fd46197f1daf42bf94d53fed8aaa3c509a2))
* **mcp:** dry runs honour tags, single flow files bring their subflows, failed starts say what to check ([#278](https://github.com/devicecloud-dev/dcd-cli/issues/278)) ([498f300](https://github.com/devicecloud-dev/dcd-cli/commit/498f3000060fa42e4646b2e153da231b629e010c))
* **upload:** retry Backblaze uploads on transient failures ([#270](https://github.com/devicecloud-dev/dcd-cli/issues/270)) ([d1cdbd4](https://github.com/devicecloud-dev/dcd-cli/commit/d1cdbd4a1c47608a49ac2723563b89839b74db96))


### Dependencies

* patch body-parser and fast-uri advisories ([#262](https://github.com/devicecloud-dev/dcd-cli/issues/262)) ([8fe73cd](https://github.com/devicecloud-dev/dcd-cli/commit/8fe73cd8d5c35a0d2919c2e6940ab377ab258a03))
* patch ip-address advisory ([#256](https://github.com/devicecloud-dev/dcd-cli/issues/256)) ([43cdf5f](https://github.com/devicecloud-dev/dcd-cli/commit/43cdf5fe437a00bad2d278a3ca6ccaae21df3d47))


### Miscellaneous

* pin the 5.11.0 promotion ([e83ae64](https://github.com/devicecloud-dev/dcd-cli/commit/e83ae6496f1452208ad6fba1b5b08dec004a6958))

## [5.10.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.9.0...v5.10.0) (2026-10-22)


### Features

* **encrypt:** list --encrypt in --help now encryption is on by defau… ([#250](https://github.com/devicecloud-dev/dcd-cli/issues/250)) ([55a0609](https://github.com/devicecloud-dev/dcd-cli/commit/55a0609abbc686021fe969c523bcaa1efa994658))
* **encrypt:** list --encrypt in --help now encryption is on by default (dcd[#1138](https://github.com/devicecloud-dev/dcd-cli/issues/1138)) ([55a0609](https://github.com/devicecloud-dev/dcd-cli/commit/55a0609abbc686021fe969c523bcaa1efa994658))
* fetch the KEK public key from the API instead of pinning it ([#251](https://github.com/devicecloud-dev/dcd-cli/issues/251)) ([452324b](https://github.com/devicecloud-dev/dcd-cli/commit/452324ba6f6313fe9e4d418c3db655e858f79540))


### Miscellaneous

* pin the 5.10.0 promotion ([d85115c](https://github.com/devicecloud-dev/dcd-cli/commit/d85115c1efc1da80b7eaeb9dacca49dd0d37257b))

## [5.9.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.8.0...v5.9.0) (2026-10-22)


### Features

* **auth:** fetch the Supabase key from the API instead of compiling it in ([#245](https://github.com/devicecloud-dev/dcd-cli/issues/245)) ([8cedb4e](https://github.com/devicecloud-dev/dcd-cli/commit/8cedb4e2f133f4300b669f877896e65c61c38820))
* **login:** reuse the last org and add --org ([#243](https://github.com/devicecloud-dev/dcd-cli/issues/243)) ([5f710d5](https://github.com/devicecloud-dev/dcd-cli/commit/5f710d55d024c6869d529c606f261530ac9013ad))


### Dependencies

* bump the minor-and-patch group across 1 directory with 5 updates ([#238](https://github.com/devicecloud-dev/dcd-cli/issues/238)) ([5fffd7a](https://github.com/devicecloud-dev/dcd-cli/commit/5fffd7ae00e2e6749271ae859c6cf6c47d98678f))


### Miscellaneous

* pin the 5.9.0 promotion ([57cf6b1](https://github.com/devicecloud-dev/dcd-cli/commit/57cf6b1fc0cb74ac4fe9f30b6659095d4321fbfc))

## [5.8.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.7.1...v5.8.0) (2026-10-16)


### Features

* **cloud:** add --priority flag for within-org run ordering ([#222](https://github.com/devicecloud-dev/dcd-cli/issues/222)) ([510d64b](https://github.com/devicecloud-dev/dcd-cli/commit/510d64baa34e3f7f19c5483f693aced20c0f0758))
* **cloud:** add --priority flag for within-org run ordering (dcd[#1581](https://github.com/devicecloud-dev/dcd-cli/issues/1581)) ([510d64b](https://github.com/devicecloud-dev/dcd-cli/commit/510d64baa34e3f7f19c5483f693aced20c0f0758))


### Bug Fixes

* **cloud:** re-send a flow submit whose response was lost ([#226](https://github.com/devicecloud-dev/dcd-cli/issues/226)) ([f4db8f9](https://github.com/devicecloud-dev/dcd-cli/commit/f4db8f9d0b51d358b62153f40c2164abc67cb078))
* **device:** drop Android API 29-31 from the --android-api-level help ([#227](https://github.com/devicecloud-dev/dcd-cli/issues/227)) ([05ea2dc](https://github.com/devicecloud-dev/dcd-cli/commit/05ea2dc292b1c8d2d453a4ec05b3c34577cf2c61))
* **validation:** mirror the API's Pixel 7 / API 36 Android default ([#225](https://github.com/devicecloud-dev/dcd-cli/issues/225)) ([3daeb94](https://github.com/devicecloud-dev/dcd-cli/commit/3daeb94e077a3819f4568c74cc5059bd8ac9ba9b))


### Performance

* **cloud:** poll results with ?view=summary and If-None-Match ([#219](https://github.com/devicecloud-dev/dcd-cli/issues/219)) ([e916c59](https://github.com/devicecloud-dev/dcd-cli/commit/e916c59631ee10aee0c315af016582747afa0b81))


### Dependencies

* bump the minor-and-patch group with 6 updates ([#220](https://github.com/devicecloud-dev/dcd-cli/issues/220)) ([2b88b64](https://github.com/devicecloud-dev/dcd-cli/commit/2b88b6489d77591f3f47b00c980e11d5e6cc2e27))

## [5.7.1](https://github.com/devicecloud-dev/dcd-cli/compare/v5.7.0...v5.7.1) (2026-10-07)


### Bug Fixes

* **deps:** clear pnpm audit (MCP SDK, source-map-js, braces) ([#214](https://github.com/devicecloud-dev/dcd-cli/issues/214)) ([f0ae9af](https://github.com/devicecloud-dev/dcd-cli/commit/f0ae9af2f7bfd51005d0e8522e6f6dee56cd001e))
* **deps:** drop node-apk to remove vulnerable node-forge ([#211](https://github.com/devicecloud-dev/dcd-cli/issues/211)) ([12fc601](https://github.com/devicecloud-dev/dcd-cli/commit/12fc601e81b5e8ae1d7c8aecd8b937d1d533a810))


### Dependencies

* bump the minor-and-patch group across 1 directory with 6 updates ([#215](https://github.com/devicecloud-dev/dcd-cli/issues/215)) ([c55d091](https://github.com/devicecloud-dev/dcd-cli/commit/c55d0919eead9f220d3a946da748d195cbdd30c5))


### Miscellaneous

* pin the 5.7.1 promotion ([7198259](https://github.com/devicecloud-dev/dcd-cli/commit/7198259e920eb23fb7867d8c1cf8070b7cbb0e55))

## [5.7.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.6.0...v5.7.0) (2026-10-01)


### Features

* Add support for encryption beta ([#202](https://github.com/devicecloud-dev/dcd-cli/issues/202)) ([d5828f4](https://github.com/devicecloud-dev/dcd-cli/commit/d5828f46a09648c9d7a9fbe09d79754103a2591f))
* **cloud:** send runner_type in the notice context for the gpu1 reti… ([#201](https://github.com/devicecloud-dev/dcd-cli/issues/201)) ([3d0b720](https://github.com/devicecloud-dev/dcd-cli/commit/3d0b720529df92838a9e712fe2b31dcfc96b43fb))
* **cloud:** send runner_type in the notice context for the gpu1 retirement ([3d0b720](https://github.com/devicecloud-dev/dcd-cli/commit/3d0b720529df92838a9e712fe2b31dcfc96b43fb))


### Dependencies

* bump the minor-and-patch group across 1 directory with 7 updates ([#198](https://github.com/devicecloud-dev/dcd-cli/issues/198)) ([404e7e5](https://github.com/devicecloud-dev/dcd-cli/commit/404e7e52f5f288b05812143d04c8433ed6ca1793))
* patch fast-uri and ip-address advisories ([#200](https://github.com/devicecloud-dev/dcd-cli/issues/200)) ([3c146d7](https://github.com/devicecloud-dev/dcd-cli/commit/3c146d794fc8617e029922f5b265dae44b5d368b))


### Miscellaneous

* pin the 5.7.0 promotion ([56539df](https://github.com/devicecloud-dev/dcd-cli/commit/56539df66c6c63646f7aeac39e9ceb62355cf47b))

## [5.6.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.5.0...v5.6.0) (2026-09-24)


### Features

* **cloud:** add --cancel-previous to supersede the previous CI run ([#164](https://github.com/devicecloud-dev/dcd-cli/issues/164)) ([169036d](https://github.com/devicecloud-dev/dcd-cli/commit/169036deef348b5955ca2c2a70169c876829eca3))
* **cloud:** validate devices and OS versions against live API data ([#190](https://github.com/devicecloud-dev/dcd-cli/issues/190)) ([3fcd962](https://github.com/devicecloud-dev/dcd-cli/commit/3fcd96250ca0e40222f0e39709f31ec4000df6e2))
* **config:** add includedPaths to ship non-flow files ([#178](https://github.com/devicecloud-dev/dcd-cli/issues/178)) ([aaf91a1](https://github.com/devicecloud-dev/dcd-cli/commit/aaf91a1ee5688bfbd261f3360d5ec4ca8e5ceb0d))
* **device:** add the iPhone 17/18 Pro/Air and M5 iPads, drop two pha… ([#187](https://github.com/devicecloud-dev/dcd-cli/issues/187)) ([bd0ad45](https://github.com/devicecloud-dev/dcd-cli/commit/bd0ad455bbd203312a182cdb0f3a1873d3a0ab9c))
* **device:** add the iPhone 17/18 Pro/Air and M5 iPads, drop two phantom slugs ([bd0ad45](https://github.com/devicecloud-dev/dcd-cli/commit/bd0ad455bbd203312a182cdb0f3a1873d3a0ab9c))


### Bug Fixes

* **auth:** refresh login sessions in the MCP server and long cloud runs ([#192](https://github.com/devicecloud-dev/dcd-cli/issues/192)) ([e1bd2b2](https://github.com/devicecloud-dev/dcd-cli/commit/e1bd2b2269166901c00f0f72152a256e8ae01201))
* **cloud:** default HTML reports to report.zip; fix animations and help ([#193](https://github.com/devicecloud-dev/dcd-cli/issues/193)) ([a73689b](https://github.com/devicecloud-dev/dcd-cli/commit/a73689b1243c1060004b66a04b8dcbf775208416))
* **cloud:** drop the stale result id from the superseded-by link ([#166](https://github.com/devicecloud-dev/dcd-cli/issues/166)) ([a781e4c](https://github.com/devicecloud-dev/dcd-cli/commit/a781e4c87e96100e83309b5b68785aa1a8ca4e15))
* **mcp:** correct the npx setup command ([#191](https://github.com/devicecloud-dev/dcd-cli/issues/191)) ([72eb5bf](https://github.com/devicecloud-dev/dcd-cli/commit/72eb5bfcf6d3e0f5a73ed943469cc18effa3f604))
* **upload:** honour DCD_ENCRYPT like dcd cloud does ([#195](https://github.com/devicecloud-dev/dcd-cli/issues/195)) ([f269271](https://github.com/devicecloud-dev/dcd-cli/commit/f2692717086768548ff12fc91ec05923edb46eec))
* v5 release blockers — installer, binary version, repeated flags, upgrade, CI output ([80eafc6](https://github.com/devicecloud-dev/dcd-cli/commit/80eafc671fdbf87e5efb3416d48b300b16b71bb4))
* **whoami:** say when an API key overrides the stored session ([#194](https://github.com/devicecloud-dev/dcd-cli/issues/194)) ([bbe3f60](https://github.com/devicecloud-dev/dcd-cli/commit/bbe3f60a80aa13a4496ef35ac6ced8ad1fea388d))


### Dependencies

* bump the minor-and-patch group with 6 updates ([#188](https://github.com/devicecloud-dev/dcd-cli/issues/188)) ([5f74ce5](https://github.com/devicecloud-dev/dcd-cli/commit/5f74ce5bf867804fba21eb24e12e31c00c519bd5))


### Miscellaneous

* pin the 5.6.0 promotion ([fab949e](https://github.com/devicecloud-dev/dcd-cli/commit/fab949ee1f0395d66a0f98d73723740f6fc35f3b))
* re-anchor the beta line and pin the next beta to 5.6.0-beta.1 ([#170](https://github.com/devicecloud-dev/dcd-cli/issues/170)) ([d089531](https://github.com/devicecloud-dev/dcd-cli/commit/d089531a50c0c239ce95c136f403b06892afe638))
* re-cut the beta to verify npm trusted publishing ([#180](https://github.com/devicecloud-dev/dcd-cli/issues/180)) ([6e720fb](https://github.com/devicecloud-dev/dcd-cli/commit/6e720fbf4d596ba3d0f9000a049ed2343f166466))

## [5.5.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.4.1...v5.5.0) (2026-09-15)


### Features

* add Pixel 8, Pixel 10 family and Pixel 11 device slugs ([#151](https://github.com/devicecloud-dev/dcd-cli/issues/151)) ([dac5d1e](https://github.com/devicecloud-dev/dcd-cli/commit/dac5d1ec88c3488802e244338684cfc0f1e2d50f))
* **cloud:** add --render-engine for the emulator software renderer ([#153](https://github.com/devicecloud-dev/dcd-cli/issues/153)) ([a2888fd](https://github.com/devicecloud-dev/dcd-cli/commit/a2888fd0154ce637a3a7fd02dc04431114df99e0))


### Bug Fixes

* register tsx's ESM loader only so mocha 12.0.1 can load find-up@8 ([#157](https://github.com/devicecloud-dev/dcd-cli/issues/157)) ([004b478](https://github.com/devicecloud-dev/dcd-cli/commit/004b47838983a6e1c6caca060e7c43f85a737f4a))


### Dependencies

* bump the minor-and-patch group with 7 updates ([#156](https://github.com/devicecloud-dev/dcd-cli/issues/156)) ([1e6e2c0](https://github.com/devicecloud-dev/dcd-cli/commit/1e6e2c087817218d9fc8da69a95089253b779d39))


### Miscellaneous

* pin the 5.5.0 promotion ([ea27543](https://github.com/devicecloud-dev/dcd-cli/commit/ea275430ad5e8369a83a07b51fd9c1ec0addd3d1))

## [5.4.1](https://github.com/devicecloud-dev/dcd-cli/compare/v5.4.0...v5.4.1) (2026-09-10)


### Miscellaneous

* promote the notices targeting change into 5.4.1 ([16f5961](https://github.com/devicecloud-dev/dcd-cli/commit/16f5961ae80666b8495000f8195fcff67c2365a1))
* release 5.4.1 ([#145](https://github.com/devicecloud-dev/dcd-cli/issues/145)) ([19dcbad](https://github.com/devicecloud-dev/dcd-cli/commit/19dcbad974922ea46a046e7d0e98b210ed32ef30))

## [5.4.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.3.1...v5.4.0) (2026-08-24)


### Miscellaneous

* release 5.4.0 ([#128](https://github.com/devicecloud-dev/dcd-cli/issues/128)) ([6311ed8](https://github.com/devicecloud-dev/dcd-cli/commit/6311ed84e282dead4cd6b96c8fade42769fb0ea5))

## [5.3.1](https://github.com/devicecloud-dev/dcd-cli/compare/v5.3.0...v5.3.1) (2026-08-18)


### Miscellaneous

* promote the [#124](https://github.com/devicecloud-dev/dcd-cli/issues/124) docs into 5.3.1 ([#125](https://github.com/devicecloud-dev/dcd-cli/issues/125)) ([ebf4b03](https://github.com/devicecloud-dev/dcd-cli/commit/ebf4b036645cab1e369b6bf81b4bf39ce5f5b75a))
* release 5.3.1 ([#119](https://github.com/devicecloud-dev/dcd-cli/issues/119)) ([36610fc](https://github.com/devicecloud-dev/dcd-cli/commit/36610fcf2e3a2c9607ac37e18a8533d9204c8db9))

## [5.3.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.2.0...v5.3.0) (2026-08-07)


### Miscellaneous

* release 5.3.0 ([#108](https://github.com/devicecloud-dev/dcd-cli/issues/108)) ([8a7a036](https://github.com/devicecloud-dev/dcd-cli/commit/8a7a0367febdf075092dd5a1475f499d144e0c23))

## [5.2.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.1.0...v5.2.0) (2026-07-13)


### Miscellaneous

* release 5.1.1 ([#73](https://github.com/devicecloud-dev/dcd-cli/issues/73)) ([ec9b322](https://github.com/devicecloud-dev/dcd-cli/commit/ec9b322e1c63c5ac31e522a92ef40b861e91ef9c))
* release 5.2.0 ([#83](https://github.com/devicecloud-dev/dcd-cli/issues/83)) ([166370d](https://github.com/devicecloud-dev/dcd-cli/commit/166370d5c0b83ebcdd59b14002e24c76b940ff3b))

## [5.1.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.0.0...v5.1.0) (2026-06-29)


### Miscellaneous

* release 5.1.0 ([#65](https://github.com/devicecloud-dev/dcd-cli/issues/65)) ([708bf35](https://github.com/devicecloud-dev/dcd-cli/commit/708bf35f5b5e34d5b7d0dd0a3e74f3b695b509c2))

## [5.0.0](https://github.com/devicecloud-dev/dcd-cli/compare/v4.4.9...v5.0.0) (2026-06-25)


### Features

* add dcd-mcp stdio MCP server ([67366c0](https://github.com/devicecloud-dev/dcd-cli/commit/67366c0bc43a105712f4f3245ea045dd227684b8))
* add dcd-mcp stdio MCP server ([0a08f3a](https://github.com/devicecloud-dev/dcd-cli/commit/0a08f3ab64aea753afa6b72bd4a4bc7b8b7af25d))
* realtime test status with polling backstop ([1284cb3](https://github.com/devicecloud-dev/dcd-cli/commit/1284cb31bfacde4a174fd3edd0063ccf018e2057))
* realtime test status with polling backstop ([74d76ce](https://github.com/devicecloud-dev/dcd-cli/commit/74d76ce41ad097425c6943bf8e11bd21774be7e7))
* submit flow tests via client-direct upload ([2e5445e](https://github.com/devicecloud-dev/dcd-cli/commit/2e5445eaa238b53bcf3013b38c9652cb70fbcb9a))
* submit flow tests via client-direct upload ([e9aaa51](https://github.com/devicecloud-dev/dcd-cli/commit/e9aaa51c6c10362e683d9259bf222f6d6b12692c))
* unified CLI output style + polling countdown/realtime indicator ([09d59e9](https://github.com/devicecloud-dev/dcd-cli/commit/09d59e9615d97a3d6ad404181a3557c8d63c39a2))
* unified CLI output style + polling countdown/realtime indicator ([5549daf](https://github.com/devicecloud-dev/dcd-cli/commit/5549dafb218d4f651b9506c390e91b6ed916e1f5))


### Bug Fixes

* harden node-apk/bplist-parser CJS named imports for ESM ([38e0018](https://github.com/devicecloud-dev/dcd-cli/commit/38e001892d981619a76cfa6a2d2b32177e23a012))
* **installer:** manage PATH via sentinel block, self-heal legacy markers ([9aa26c1](https://github.com/devicecloud-dev/dcd-cli/commit/9aa26c15cae3186bd54cbe8d1a4d66badd98a4f8))
* **installer:** manage PATH via sentinel block, self-heal legacy markers ([e848813](https://github.com/devicecloud-dev/dcd-cli/commit/e848813bfa63d7d7955ec23cc5b2ef71e45d57f0))
* use British spelling for clack cancellation message ([8841587](https://github.com/devicecloud-dev/dcd-cli/commit/8841587d81aa4ede1970897f1c5314ea936a07f3))
* use British spelling for clack cancellation message ([3a7aa61](https://github.com/devicecloud-dev/dcd-cli/commit/3a7aa6195ce5bf2715068ff2760f523b328117ed))
* v5 release blockers — installer, binary version, repeated flags, upgrade, CI output ([a041af6](https://github.com/devicecloud-dev/dcd-cli/commit/a041af61dd59a9c25f42f98b969a2654ddc32bd5))


### Miscellaneous

* seed 5.0.0 production release ([319af41](https://github.com/devicecloud-dev/dcd-cli/commit/319af41e06a2e5c507f3e50dea0cf2afed5786bf))
* seed 5.0.0-beta.0 release ([b98a320](https://github.com/devicecloud-dev/dcd-cli/commit/b98a320e88dfdca491dd231a43ee6a7c0acd216d))

## [5.0.0-beta.3](https://github.com/devicecloud-dev/dcd-cli/compare/v5.0.0-beta.2...v5.0.0-beta.3) (2026-06-25)


### Features

* **live:** add a beta warning to `dcd live start` ([#54](https://github.com/devicecloud-dev/dcd-cli/issues/54)) ([a02584f](https://github.com/devicecloud-dev/dcd-cli/commit/a02584fe574fd687539d0be424c658c743aaae8a))


### Bug Fixes

* stop CLA locking release PRs (breaks release pipeline) ([#52](https://github.com/devicecloud-dev/dcd-cli/issues/52)) ([bd60298](https://github.com/devicecloud-dev/dcd-cli/commit/bd6029847b9eccfe9078ae21b40ad548e4ef8985))

## [5.0.0-beta.2](https://github.com/devicecloud-dev/dcd-cli/compare/v5.0.0-beta.1...v5.0.0-beta.2) (2026-06-24)


### Features

* **cloud:** drop legacy Maestro removed-versions block; soft-warn on deprecated 1.39.5/1.41.0 ([62c7672](https://github.com/devicecloud-dev/dcd-cli/commit/62c767295cb99339cbc3326c6bf319caf637d649))
* **cloud:** Maestro deprecation — drop legacy hard-block, soft-warn 1.39.5/1.41.0 ([ee995e7](https://github.com/devicecloud-dev/dcd-cli/commit/ee995e7ebefb7ddfd3678bea27adf4751a39e879))
* **cloud:** warn on deprecated iOS 16 (removal 2026-08-23) ([d794695](https://github.com/devicecloud-dev/dcd-cli/commit/d794695529c9dce938d16199e336d6698e21bff9))
* **cloud:** warn on deprecated iOS 16 (removal 2026-08-23) ([ea62f72](https://github.com/devicecloud-dev/dcd-cli/commit/ea62f724653b3e1173036c4abe66aa4e110c0a0e))


### Bug Fixes

* **ci:** keep dependabot and fork PRs green ([#46](https://github.com/devicecloud-dev/dcd-cli/issues/46)) ([dc87257](https://github.com/devicecloud-dev/dcd-cli/commit/dc872572846fbe0d9760902cda3380edee1ef2ff))
* **installer:** make beta opt-in, add stable/beta channels ([ec16bcc](https://github.com/devicecloud-dev/dcd-cli/commit/ec16bccd044f892f7fd1997aac977c77aa14376d))
* **installer:** make beta opt-in, default to stable channel ([88c3532](https://github.com/devicecloud-dev/dcd-cli/commit/88c3532f8a3c6de7210c2d66d819838ea4c99fad))
* suppress refresh countdown in quiet mode ([10eade4](https://github.com/devicecloud-dev/dcd-cli/commit/10eade42c80f42df05b165e3f83e1190aeabfd80))
* suppress refresh countdown in quiet mode ([d543981](https://github.com/devicecloud-dev/dcd-cli/commit/d543981b0e2dc274d664bf378da4154a77a6d2e8))
* **upgrade:** compare prerelease versions per SemVer ([f77841f](https://github.com/devicecloud-dev/dcd-cli/commit/f77841fae397e3b8d88b7ba6876b98f65026f089))
* **upgrade:** compare prerelease versions per SemVer ([6c533e7](https://github.com/devicecloud-dev/dcd-cli/commit/6c533e7ae9e55b64e5ffe63a9c9a6934e9250938))
* v5 release blockers — installer, binary version, repeated flags, upgrade, CI output ([d780e55](https://github.com/devicecloud-dev/dcd-cli/commit/d780e55093b314fe9855890db145188e2735beb3))
* v5 release blockers — installer, binary version, repeated flags,… ([#51](https://github.com/devicecloud-dev/dcd-cli/issues/51)) ([d780e55](https://github.com/devicecloud-dev/dcd-cli/commit/d780e55093b314fe9855890db145188e2735beb3))

## [5.0.0-beta.1](https://github.com/devicecloud-dev/dcd-cli/compare/v5.0.0-beta.0...v5.0.0-beta.1) (2026-06-23)


### Features

* add dcd-mcp stdio MCP server ([67366c0](https://github.com/devicecloud-dev/dcd-cli/commit/67366c0bc43a105712f4f3245ea045dd227684b8))
* add dcd-mcp stdio MCP server ([0a08f3a](https://github.com/devicecloud-dev/dcd-cli/commit/0a08f3ab64aea753afa6b72bd4a4bc7b8b7af25d))
* realtime test status with polling backstop ([1284cb3](https://github.com/devicecloud-dev/dcd-cli/commit/1284cb31bfacde4a174fd3edd0063ccf018e2057))
* realtime test status with polling backstop ([74d76ce](https://github.com/devicecloud-dev/dcd-cli/commit/74d76ce41ad097425c6943bf8e11bd21774be7e7))
* submit flow tests via client-direct upload ([2e5445e](https://github.com/devicecloud-dev/dcd-cli/commit/2e5445eaa238b53bcf3013b38c9652cb70fbcb9a))
* submit flow tests via client-direct upload ([e9aaa51](https://github.com/devicecloud-dev/dcd-cli/commit/e9aaa51c6c10362e683d9259bf222f6d6b12692c))
* unified CLI output style + polling countdown/realtime indicator ([09d59e9](https://github.com/devicecloud-dev/dcd-cli/commit/09d59e9615d97a3d6ad404181a3557c8d63c39a2))
* unified CLI output style + polling countdown/realtime indicator ([5549daf](https://github.com/devicecloud-dev/dcd-cli/commit/5549dafb218d4f651b9506c390e91b6ed916e1f5))


### Bug Fixes

* harden node-apk/bplist-parser CJS named imports for ESM ([38e0018](https://github.com/devicecloud-dev/dcd-cli/commit/38e001892d981619a76cfa6a2d2b32177e23a012))
* **installer:** manage PATH via sentinel block, self-heal legacy markers ([9aa26c1](https://github.com/devicecloud-dev/dcd-cli/commit/9aa26c15cae3186bd54cbe8d1a4d66badd98a4f8))
* **installer:** manage PATH via sentinel block, self-heal legacy markers ([e848813](https://github.com/devicecloud-dev/dcd-cli/commit/e848813bfa63d7d7955ec23cc5b2ef71e45d57f0))
* use British spelling for clack cancellation message ([8841587](https://github.com/devicecloud-dev/dcd-cli/commit/8841587d81aa4ede1970897f1c5314ea936a07f3))
* use British spelling for clack cancellation message ([3a7aa61](https://github.com/devicecloud-dev/dcd-cli/commit/3a7aa6195ce5bf2715068ff2760f523b328117ed))

## [5.0.0-beta.0](https://github.com/devicecloud-dev/dcd-cli/compare/v5.0.0...v5.0.0-beta.0) (2026-06-19)


### Miscellaneous

* seed 5.0.0-beta.0 release ([b98a320](https://github.com/devicecloud-dev/dcd-cli/commit/b98a320e88dfdca491dd231a43ee6a7c0acd216d))
