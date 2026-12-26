# libjingle calls these Java types and methods by name through JNI. The WebRTC
# AAR in this project does not ship consumer rules for these callbacks.
-keep class org.webrtc.** { *; }
-keep interface org.webrtc.** { *; }
