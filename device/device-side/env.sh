# Environment for rmscreen-screen; sourced by run.sh and dev.sh.
export QT_QUICK_BACKEND=epaper
export QT_QPA_EVDEV_TOUCHSCREEN_PARAMETERS="rotate=180:invertx"
export QT_FORCE_STDERR_LOGGING=1
export QT_MESSAGE_PATTERN="%{time yyyy-MM-dd hh:mm:ss.zzz} %{category} %{type}: %{message}"
export QT_LOGGING_RULES="${QT_LOGGING_RULES:-*.debug=false;rm.*=true;rm.epaperkeyboardhandler*=false;qml.debug=true}"
export FONTCONFIG_FILE=/home/root/rmscreen/fonts.conf
