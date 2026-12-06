package com.scenix.tv.core

import android.content.Context

/** Read the anonymous seed retained by previous installs for public YouTube requests. */
internal object TubeVisitor {
    fun data(context: Context): String = context.getSharedPreferences("scenix", Context.MODE_PRIVATE)
        .getString("tube_visitor_seed", "").orEmpty()
}
