{
  description = "fileshare (Cloudflare Workers + R2) dev shell";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
      in {
        devShells.default = pkgs.mkShell {
          packages = [
            # Wrangler v4, TypeScript and Vitest come from package.json via npm,
            # as the spec requires (`npx wrangler ...`). Node 24 is current LTS.
            pkgs.nodejs_24
            pkgs.jq   # inspect /api JSON responses
            pkgs.curl # hit /__scheduled under `wrangler dev --test-scheduled`
          ];

          env = {
            WRANGLER_SEND_METRICS = "false";
          };

          shellHook = ''
            # npm-installed workerd (wrangler dev, vitest-pool-workers) is a
            # generic-linux ELF; on NixOS it runs through nix-ld.
            if [ -e /etc/NIXOS ] && [ -z "''${NIX_LD:-}" ]; then
              echo "warning: nix-ld not active; workerd from npm will fail to start" >&2
            fi

            # Use project-local wrangler/tsc/vitest without the npx prefix
            export PATH="$PWD/node_modules/.bin:$PATH"

            echo "fileshare dev shell: node $(node --version), npm $(npm --version)"
          '';
        };
      });
}
