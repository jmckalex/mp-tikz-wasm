#!/usr/bin/env python3
# gs-native.py LIBGS ARG... — run the native Ghostscript library pinned in
# vendor/GHOSTSCRIPT.lock (vendor/ghostscript/native/libgs.10.08.dylib: the
# Ghostscript port's tree, built with -ffp-contract=off so its arithmetic is
# gs.wasm's) through its C API, the way a `gs ARG...` command line would:
# one fresh instance per call. The golden tests' stand-in for the wasm
# Ghostscript wherever the pinned gs.wasm lacks a device (its lean variant has
# no pdfwrite). Exit status: 0, or 1 with Ghostscript's error code on stderr.
import ctypes, sys

def main():
    if len(sys.argv) < 3:
        sys.stderr.write('usage: gs-native.py LIBGS ARG...\n')
        return 2
    gs = ctypes.CDLL(sys.argv[1])
    inst = ctypes.c_void_p()
    code = gs.gsapi_new_instance(ctypes.byref(inst), None)
    if code < 0:
        sys.stderr.write(f'gsapi_new_instance: {code}\n')
        return 1
    gs.gsapi_set_arg_encoding(inst, 1)   # GS_ARG_ENCODING_UTF8
    argv = ['gs'] + sys.argv[2:]
    arr = (ctypes.c_char_p * len(argv))(*[a.encode('utf-8') for a in argv])
    code = gs.gsapi_init_with_args(inst, len(argv), arr)
    code1 = gs.gsapi_exit(inst)
    gs.gsapi_delete_instance(inst)
    if code == -101:   # gs_error_Quit: a normal end (-dBATCH ends with quit)
        code = 0
    if code == 0 and code1 < 0:
        code = code1
    if code < 0:
        sys.stderr.write(f'gs-native: Ghostscript error {code}\n')
        return 1
    return 0

if __name__ == '__main__':
    sys.exit(main())
