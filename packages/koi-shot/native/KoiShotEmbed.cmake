# KoiShotEmbed.cmake —— 注入式构建模块
# ---------------------------------------------------------------------------
# 目标：从一份**完全未修改**的 KoiShot 源码树里，额外产出一个动态库
#   koishot_core   SHARED  截屏核心（导出 embed/koishot_embed.h 的 C ABI）
#
# 不出可执行文件：Node 通过 napi-rs 用 libloading 直接加载本库，在同进程内起一条
# UI 线程跑 QApplication。风险与取舍见 SPEC §1、§5。
#
# 怎么做到「不改源码又能拿到它的全部源文件清单」：
#   CMake 有一个官方扩展点 —— CMAKE_PROJECT_INCLUDE。它指定的文件会在**每个
#   project() 调用之后**被 include 进当前作用域。于是：
#
#       cmake -S <KoiShot> -B <build> -DCMAKE_PROJECT_INCLUDE=<本文件>
#
#   本文件在 KoiShot 的 project(koiShot ...) 之后立刻执行，此时上下文就是
#   KoiShot 的顶层目录（CMAKE_SOURCE_DIR / CMAKE_CURRENT_SOURCE_DIR 都指向它），
#   所有 include(cmake/*.cmake) 的守卫、thirdpart 路径、git 版本探测全部保持原样。
#
#   但那一刻 koishot_app 这个目标还不存在（它在文件后半段才定义）。所以这里不直接
#   建目标，而是用 cmake_language(DEFER) 把一个函数调用推迟到**该目录处理结束时**
#   执行 —— 那时所有目标都已就绪，我们只需 link 它们。
#
# 为什么必须 link koishot_app（OBJECT 库）而不是自己列源文件：
#   那 400 个 TU 的清单只在 KoiShot 的 CMakeLists 里维护一份，复制第二份必然漂移
#   （还牵扯 WIN32/APPLE 条件追加、ONNX/QHotkey/zxing 的宏与链接项）。
#   OBJECT 库的 .obj 在「直接 target_link_libraries」时会被带进链接行，
#   与 koiShot 可执行目标的做法完全一致。
# ---------------------------------------------------------------------------

if(NOT CMAKE_VERSION VERSION_GREATER_EQUAL "3.19")
    message(FATAL_ERROR "KoiShotEmbed.cmake 需要 CMake >= 3.19（cmake_language(DEFER)）")
endif()

# CMAKE_PROJECT_INCLUDE 对**每一个** project() 都生效，包括 add_subdirectory 进来的
# 第三方工程（KoiShot 会拉 thirdpart/zxing-cpp，它有自己 project()）。那些调用点必须
# 立刻退出，否则 DEFER 会注册到子目录的作用域里，在那里等 koishot_app —— 永远等不到。
if(NOT CMAKE_CURRENT_SOURCE_DIR STREQUAL CMAKE_SOURCE_DIR)
    return()
endif()

set(KOISHOT_EMBED_DIR "${CMAKE_CURRENT_LIST_DIR}" CACHE PATH "koi-shot 原生封装的源码目录")

function(koishot_embed_add_targets)
    if(TARGET koishot_core)
        return()
    endif()

    if(NOT TARGET koishot_app)
        message(FATAL_ERROR
            "koishot_app 目标不存在：CMAKE_PROJECT_INCLUDE 指向的模块没能在 KoiShot 顶层生效")
    endif()

    # koishot_app 是 OBJECT 库，KoiShot 自己没开 POSITION_INDEPENDENT_CODE。
    # 把这些 .o 直接链进共享库时，aarch64 的链接器比 x86_64 严格得多：
    #   relocation R_AARCH64_ADR_PREL_PG_HI21 against symbol `_ZTV11NumberShape'
    #   ... recompile with -fPIC
    # x64 侥幸能过（所以 linux-x64-gnu 一直没暴露），arm64 必失败。
    # 开在 koishot_app 上而不是全局，只影响被复用的这批对象。
    set_target_properties(koishot_app PROPERTIES POSITION_INDEPENDENT_CODE ON)

    set(_embed "${KOISHOT_EMBED_DIR}")
    set(_sources
        "${_embed}/embed/koishot_embed.cpp"
        "${_embed}/embed/koishot_embed.h"

        "${_embed}/embed/embed_bootstrap.h"
        "${_embed}/embed/embed_bootstrap.cpp"
        "${_embed}/embed/embed_host.h"
        "${_embed}/embed/embed_host.cpp"
        "${_embed}/embed/embed_log.h"
        "${_embed}/embed/embed_options.h"
        "${_embed}/embed/embed_options.cpp"
        "${_embed}/embed/embed_platform.h"
        "${_embed}/embed/embed_platform.cpp"
        "${_embed}/embed/embed_result.h"
        "${_embed}/embed/embed_result.cpp"
        "${_embed}/embed/embed_runtime.h"
        "${_embed}/embed/embed_runtime.cpp"
        "${_embed}/embed/embed_session.h"
        "${_embed}/embed/embed_session.cpp"
    )

    # qt_add_library 而不是 add_library：qml.qrc 要经 AUTORCC 挂到**这个**目标上。
    # 图标与 QSS 全在资源里，库离开 qrc 会变成一片空白且不报错。
    qt_add_library(koishot_core SHARED ${_sources} "${CMAKE_SOURCE_DIR}/qml.qrc")

    target_include_directories(koishot_core PRIVATE "${_embed}")

    # PRIVATE：koishot_app 的 usage requirements（Qt 模块、include 路径、ONNX/QHotkey/
    # zxing 的链接项与宏）都要传进来，但它不该成为别的目标的依赖。
    target_link_libraries(koishot_core PRIVATE koishot_app)

    # KOISHOT_EMBED_BUILD 让 koishot_embed.h 里的 KOI_API 展开成 dllexport。
    target_compile_definitions(koishot_core PRIVATE KOISHOT_EMBED_BUILD)

    # 运行期怎么找到同目录的 Qt：
    #   macOS  @loader_path（dylib 自己所在目录）
    #   Linux  $ORIGIN（同上；build-native.mjs 会把 libQt6*.so* 拷到旁边）
    # BUILD_WITH_INSTALL_RPATH ON 让**构建产物**直接带上这条 rpath —— 我们没有
    # install 步骤，只在链接后才设 rpath 等于没设，Node dlopen 时会找不到 Qt 库。
    if(APPLE)
        set(_koishot_embed_rpath "@loader_path")
    else()
        set(_koishot_embed_rpath "$ORIGIN")
    endif()

    set_target_properties(koishot_core PROPERTIES
        OUTPUT_NAME "koishot_core"
        # 只导出 KOI_API 标记的那几个函数，避免与宿主（Node / Electron 插件）里的
        # 同名符号互相劫持。Windows 上没有 ELF 的 visibility，靠显式 __declspec。
        CXX_VISIBILITY_PRESET hidden
        VISIBILITY_INLINES_HIDDEN ON
        VERSION "${PROJECT_VERSION}"
        SOVERSION "${PROJECT_VERSION_MAJOR}"
        MACOSX_RPATH ON
        INSTALL_RPATH "${_koishot_embed_rpath}"
        BUILD_WITH_INSTALL_RPATH ON
    )

    message(STATUS "koiShot embed: koishot_core（源码目录 ${_embed}）")
endfunction()

# 推迟到本目录处理结束时执行：此刻 koishot_app 已定义、Qt 已 setup、宏已就绪。
cmake_language(DEFER CALL koishot_embed_add_targets)
