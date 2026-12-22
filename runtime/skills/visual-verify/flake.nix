{
  description = "visual-verify: DPR=2 screenshot capture with matched python + playwright + browsers (works on NixOS without uv)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = import nixpkgs { inherit system; };
        pythonEnv = pkgs.python3.withPackages (ps: with ps; [
          playwright
          pyyaml
        ]);
      in {
        packages.default = pkgs.writeShellApplication {
          name = "visual-verify";
          runtimeInputs = [ pythonEnv ];
          # The nix-managed browsers: playwright and its browsers come from one nixpkgs pin,
          # so they match (uv run on NixOS hits the mismatch SKILL.md describes).
          text = ''
            export PLAYWRIGHT_BROWSERS_PATH="${pkgs.playwright-driver.browsers}"
            # Bypass the `uv run --script` shebang.
            exec python3 ${./bin/screenshot} "$@"
          '';
        };

        apps.default = {
          type = "app";
          program = "${self.packages.${system}.default}/bin/visual-verify";
        };

        devShells.default = pkgs.mkShell {
          packages = [ pythonEnv ];
          shellHook = ''
            export PLAYWRIGHT_BROWSERS_PATH="${pkgs.playwright-driver.browsers}"
            echo "visual-verify devshell — python + playwright + browsers pinned"
          '';
        };
      });
}
