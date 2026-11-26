cmake_minimum_required(VERSION 3.16)
project(rmscreen VERSION 0.1 LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

find_package(Qt6 REQUIRED COMPONENTS Quick Network WebSockets DBus)
qt_standard_project_setup(REQUIRES 6.5)

# The Blitz half, built by ../container/build.sh.
set(SCREEN_CORE "/build/core/armv7-unknown-linux-gnueabihf/release/libscreen_core.a" CACHE FILEPATH "libscreen_core.a")

qt_add_executable(rmscreen-screen main.cpp history.h link.h pageview.h power.h)
qt_add_qml_module(rmscreen-screen
    URI rmscreen
    VERSION 1.0
    QML_FILES Main.qml)

# The SDK links with --as-needed, so the system libraries the Rust library needs
# (rustc --print native-static-libs) come after it.
target_link_libraries(rmscreen-screen PRIVATE Qt6::Quick Qt6::Network Qt6::WebSockets Qt6::DBus ${SCREEN_CORE} gcc_s util rt pthread m dl c)
target_link_options(rmscreen-screen PRIVATE -Wl,--gc-sections)
