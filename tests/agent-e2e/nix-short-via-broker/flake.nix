{
  outputs = { self }: {
    packages.x86_64-linux.greeting = derivation {
      name = "render-atlas-2.4";
      system = "x86_64-linux";
      builder = "/bin/sh";
      args = [ "-c" "echo hi > $out" ];
    };
  };
}
