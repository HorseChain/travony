const fs = require("fs");
const path = require("path");
const { withAppBuildGradle, withDangerousMod } = require("@expo/config-plugins");

// react-native-agora (RTC) and agora-react-native-rtm (RTM) both bundle
// lib/<abi>/libaosl.so. Gradle's mergeNativeLibs fails with
// DuplicateRelativeFileException unless we tell it to pick one copy.
//
// Which copy wins matters: the RTM copy is older and lacks 12 functions the RTC
// engine needs (aosl_so_register_group, the named timers, ...). When it won, the
// engine started but never connected, so joining a channel produced no events.
// We ship the RTC copy (plugins/agora-libaosl/<abi>/libaosl.so, taken from
// io.agora.rtc:agora-special-full:4.6.2.70, a superset that RTM also works with)
// in the app's own jniLibs, which always takes priority over library copies.
const ABIS = ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"];

function withAgoraPickFirst(config) {
  config = withAppBuildGradle(config, (cfg) => {
    if (!cfg.modResults.contents.includes("**/libaosl.so")) {
      cfg.modResults.contents = cfg.modResults.contents.replace(
        /android\s*\{/,
        "android {\n    packagingOptions {\n        jniLibs {\n            pickFirsts += ['**/libaosl.so']\n        }\n    }\n"
      );
    }
    return cfg;
  });

  return withDangerousMod(config, [
    "android",
    async (cfg) => {
      const srcRoot = path.join(cfg.modRequest.projectRoot, "plugins", "agora-libaosl");
      const destRoot = path.join(cfg.modRequest.platformProjectRoot, "app", "src", "main", "jniLibs");
      for (const abi of ABIS) {
        const src = path.join(srcRoot, abi, "libaosl.so");
        if (!fs.existsSync(src)) {
          throw new Error(`withAgoraPickFirst: missing ${src}`);
        }
        fs.mkdirSync(path.join(destRoot, abi), { recursive: true });
        fs.copyFileSync(src, path.join(destRoot, abi, "libaosl.so"));
      }
      return cfg;
    },
  ]);
}

module.exports = withAgoraPickFirst;
