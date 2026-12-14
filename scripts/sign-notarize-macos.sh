#!/bin/bash
# Sign, package, notarize and staple a built app:
#
#   scripts/sign-notarize-macos.sh "IYAGI Term.app" IYAGI.Term_<version>_aarch64.dmg
#
# SIGN_IDENTITY   Developer ID Application identity, or "-" for a local dry run
#                 (ad-hoc signature, no notarization: never a release).
# NOTARY_ARGS     notarytool credentials, e.g. "--keychain-profile iyagi-notary"
#                 or "--key <file.p8> --key-id <id> --issuer <uuid>".
#
# It runs no code from the repository or from npm/cargo, so it is the only step of
# .github/workflows/release.yml that sees the signing secrets.
set -euo pipefail

app=${1:?app bundle} dmg=${2:?output dmg}
: "${SIGN_IDENTITY:?}"
[ -d "$app/Contents/MacOS" ] || { echo "not an app bundle: $app" >&2; exit 1; }
[ ! -e "$dmg" ] || { echo "already exists: $dmg" >&2; exit 1; }

flags=(--force --options runtime)
if [ "$SIGN_IDENTITY" != - ]; then
  [[ "$SIGN_IDENTITY" == "Developer ID Application:"* ]] || { echo "not a Developer ID identity" >&2; exit 1; }
  : "${NOTARY_ARGS:?}"
  flags+=(--timestamp)
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Work on a copy: a failed run must not leave the input half signed.
ditto "$app" "$work/dmg/$(basename "$app")"
app="$work/dmg/$(basename "$app")"

# Inside out: the bundle signature seals the daemon's.
codesign "${flags[@]}" --identifier iyagi-termd --sign "$SIGN_IDENTITY" "$app/Contents/MacOS/iyagi-termd"
codesign "${flags[@]}" --sign "$SIGN_IDENTITY" "$app"
codesign --verify --deep --strict "$app"

ln -s /Applications "$work/dmg/Applications"
hdiutil create -quiet -volname "IYAGI Term" -srcfolder "$work/dmg" -format UDZO "$work/out.dmg"

if [ "$SIGN_IDENTITY" = - ]; then
  echo "dry run: ad-hoc signature, not notarized — NOT a release" >&2
else
  codesign --force --timestamp --sign "$SIGN_IDENTITY" "$work/out.dmg"
  # shellcheck disable=SC2086 # NOTARY_ARGS is a word list by contract
  result=$(xcrun notarytool submit "$work/out.dmg" $NOTARY_ARGS --wait --output-format json)
  echo "$result"
  [ "$(plutil -extract status raw -o - - <<<"$result")" = Accepted ] || { echo "notarization was not accepted" >&2; exit 1; }
  xcrun stapler staple "$work/out.dmg"
  xcrun stapler validate "$work/out.dmg"
  spctl --assess --type open --context context:primary-signature "$work/out.dmg"
fi
mv "$work/out.dmg" "$dmg"
shasum -a 256 "$dmg"
