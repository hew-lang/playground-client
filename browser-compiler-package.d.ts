// What the worker uses of the optional peer dependency, so that building this
// package does not need the 20 MB compiler.
declare module '@hew-lang/browser-compiler' {
  type Package = import('./hew-compiler-service.js').CompilerPackage;
  const init: Package['init'];
  export default init;
  export const Compiler: Package['Compiler'];
}
