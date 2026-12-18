# Packages a TypeScript MCP server directory (server.mts, package.json,
# package-lock.json) for nixos-config: callPackage it from
# overlays/source-mcp-servers.nix with `src` set to the server's directory in
# the claude-config source input.
{ pkgs, src, pname, version ? "1.0.0" }:
pkgs.buildNpmPackage {
  inherit pname version src;
  npmDeps = pkgs.importNpmLock { npmRoot = src; };
  npmConfigHook = pkgs.importNpmLock.npmConfigHook;
  nodejs = pkgs.nodejs_22;
  dontNpmBuild = true;
  nativeBuildInputs = [ pkgs.makeWrapper ];
  # Node refuses to strip types from a .mts under node_modules, so the server
  # lives in share/, beside its own node_modules.
  installPhase = ''
    runHook preInstall
    mkdir -p $out/share/${pname} $out/bin
    cp -r server.mts package.json node_modules $out/share/${pname}/
    makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/${pname} \
      --add-flags $out/share/${pname}/server.mts
    runHook postInstall
  '';
}
