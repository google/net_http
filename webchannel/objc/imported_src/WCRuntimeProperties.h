#import <Foundation/Foundation.h>

typedef void (^WCAckCommitCallbackBlock)(void);

typedef NS_ENUM(NSInteger, WCRequestError) {
  WCRequestErrorNone,
  WCRequestErrorStatus,
  WCRequestErrorNoData,
  WCRequestErrorTimeout,
  WCRequestErrorUnknownSessionID,
  WCRequestErrorBadData,
  WCRequestErrorHandlerException,
  WCRequestErrorBrowserOffline,
};

typedef NS_ENUM(NSInteger, WCTransportError) {
  WCTransportErrorNone,
  WCTransportErrorAccessDenied,
  WCTransportErrorFileNotFound,
  WCTransportErrorSilentError,
  WCTransportErrorCustomError,
  WCTransportErrorException,
  WCTransportErrorHTTPError,
  WCTransportErrorAbort,
  WCTransportErrorTimeout,
  WCTransportErrorOffline,
};

@interface WCLastError : NSObject <NSCopying>

@property(nonatomic, readonly) int statusCode;
@property(nonatomic, readonly) WCRequestError requestError;
@property(nonatomic, readonly) WCTransportError transportError;

- (instancetype)initWithStatusCode:(int)statusCode
                      requestError:(WCRequestError)requestError
                    transportError:(WCTransportError)transportError NS_DESIGNATED_INITIALIZER;

@end

/** The runtime properties of the WebChannel instance. */
@interface WCRuntimeProperties : NSObject

/** The last HTTP status code received by the channel. */
@property(nonatomic, readonly) int lastStatusCode;

/** Whether the backchannel is currently utilizing binary encoding. */
@property(nonatomic, readonly, getter=isBackChannelBinaryEncodingEnabled)
    BOOL backChannelBinaryEncodingEnabled;

/** Populated only under @c WCClientNetworkingMobile. */
@property(nonatomic, readonly) WCLastError *lastError;

/**
 * The list of messages that have not received commit-ack from the server;
 * or if no commit has been issued, the list of messages that have not been
 * delivered to the server application. Populated only under @c WCClientNetworkingMobile,
 * sorted by send order; empty inside @c webChannel:encounteredError: before close.
 */
@property(nonatomic, readonly) NSArray<NSString *> *nonAckedMessages;

/**
 * Generates an in-band commit request to the server.
 *
 * @param ackCommitCallbackBlock The callback will be invoked once an acknowledgement
 *     has been received for the current commit or any newly issued commit.
 * @see http://shortn/_AW5F0PZ789
 */
- (void)commit:(WCAckCommitCallbackBlock)ackCommitCallbackBlock;

@end
